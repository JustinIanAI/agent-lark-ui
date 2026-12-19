/**
 * UX-003: inbound merge_forward auto-expansion.
 *
 * Covers the pure expansion module (chronological transcript building,
 * nesting depth, cycle protection, bounds, sanitization) and the bridge
 * integration invariant: Feishu im.message.get MUST only be called after
 * every inbound security gate has passed, with a fail-graceful fallback
 * so the webhook still delivers when expansion fails.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expandMergeForward,
  formatMergeForwardTranscript,
  sanitizeControlChars,
  DEFAULT_MERGE_FORWARD_MAX_DEPTH,
  DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
  DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
} from '../src/merge-forward.mjs';
import { createIncomingHandler } from '../src/bridge.mjs';
import { createLogger } from '../src/logger.mjs';

const WEBHOOK_URL = 'https://agent.example.com/api/hooks/lark/top-secret-token';

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: 'app-secret-value',
    webhookUrl: WEBHOOK_URL,
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: [],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    targetLabel: 'Agent',
    envFile: null,
    ...overrides,
  };
}

function captureLogger() {
  const lines = [];
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-01-01T00:00:00.000Z',
    secrets: ['app-secret-value', WEBHOOK_URL],
    sink: { debug: lines.push.bind(lines), info: lines.push.bind(lines), warn: lines.push.bind(lines), error: lines.push.bind(lines) },
  });
  return { lines, logger };
}

function childMessage({
  messageId,
  messageType = 'text',
  content,
  sender = { sender_id: { open_id: 'ou_child' }, sender_type: 'user' },
  createTime = '1700000000',
  messageOverrides = {},
}) {
  return {
    message_id: messageId,
    message_type: messageType,
    content: typeof content === 'string' ? content : JSON.stringify(content ?? { text: '' }),
    sender,
    create_time: createTime,
    ...messageOverrides,
  };
}

function mergeForwardEvent({ messageOverrides = {}, ...rest } = {}) {
  return {
    event_id: 'evt_mf_1',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: 'om_root',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      message_type: 'merge_forward',
      content: JSON.stringify({ title: '群聊的聊天记录' }),
      mentions: [],
      ...messageOverrides,
    },
    ...rest,
  };
}

// --- Pure module tests ---------------------------------------------------

test('expandMergeForward expands children chronologically and skips the root container', async () => {
  const children = [
    childMessage({
      messageId: 'om_c2',
      content: { text: 'second' },
      createTime: '1700000002',
    }),
    childMessage({
      messageId: 'om_root',
      content: { text: 'root container itself' },
      createTime: '1700000000',
    }),
    childMessage({
      messageId: 'om_c1',
      content: { text: 'first' },
      createTime: '1700000001',
    }),
  ];
  const getMessage = async () => ({ code: 0, data: { items: children } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.messageIds,
    ['om_c1', 'om_c2'],
    'root container message must never be duplicated into the transcript',
  );
  assert.match(result.text, /^\[合并转发聊天记录 · 2 条\]$/m);
  assert.match(result.text, /\[1\] ou_child \(text\): first/);
  assert.match(result.text, /\[2\] ou_child \(text\): second/);
  assert.doesNotMatch(result.text, /root container itself/);
});

test('expandMergeForward renders post rich text and clean placeholders for non-text children', async () => {
  const children = [
    childMessage({
      messageId: 'om_post',
      messageType: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '公告',
          content: [
            [{ tag: 'text', text: 'hello ' }],
            [{ tag: 'a', text: 'link', href: 'https://example.com' }],
            [{ tag: 'at', userId: 'ou_x' }],
          ],
        },
      }),
      createTime: '1700000001',
    }),
    childMessage({
      messageId: 'om_img',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_1' }),
      createTime: '1700000002',
    }),
    childMessage({
      messageId: 'om_file',
      messageType: 'file',
      content: JSON.stringify({ file_key: 'file_1' }),
      createTime: '1700000003',
    }),
    childMessage({
      messageId: 'om_card',
      messageType: 'interactive',
      content: JSON.stringify({ schema: '2.0' }),
      createTime: '1700000004',
    }),
    childMessage({
      messageId: 'om_unknown',
      messageType: 'share_chat',
      content: '{}',
      createTime: '1700000005',
    }),
  ];
  const getMessage = async () => ({ code: 0, data: { items: children } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /hello/);
  assert.match(result.text, /link/);
  assert.doesNotMatch(result.text, /ou_x/);
  assert.match(result.text, /\[image\]/);
  assert.match(result.text, /\[file\]/);
  assert.match(result.text, /\[card\]/);
});

test('expandMergeForward expands nested merge_forward up to maxDepth and stops deeper', async () => {
  const inner = [
    childMessage({
      messageId: 'om_inner',
      messageType: 'text',
      content: { text: 'deep leaf' },
      createTime: '1700000010',
    }),
  ];
  const middle = [
    childMessage({
      messageId: 'om_middle',
      messageType: 'merge_forward',
      content: JSON.stringify({}),
      createTime: '1700000005',
    }),
  ];
  const outer = [
    childMessage({
      messageId: 'om_shallow',
      messageType: 'text',
      content: { text: 'shallow leaf' },
      createTime: '1700000001',
    }),
    childMessage({
      messageId: 'om_middle',
      messageType: 'merge_forward',
      content: JSON.stringify({}),
      createTime: '1700000005',
    }),
  ];
  const calls = [];
  const getMessage = async (messageId) => {
    calls.push(messageId);
    if (messageId === 'om_middle') return { code: 0, data: { items: inner } };
    if (messageId === 'om_root') return { code: 0, data: { items: outer } };
    return { code: 0, data: { items: [] } };
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /shallow leaf/);
  assert.match(result.text, /deep leaf/);
  assert.deepEqual(calls.sort(), ['om_middle', 'om_root']);
});

test('expandMergeForward respects a custom maxDepth of 1 without expanding nested containers', async () => {
  // maxDepth 1: the root's merge_forward child IS expanded (one hop), but a
  // merge_forward grandchild is not (that would be hop two).
  const outer = [
    childMessage({
      messageId: 'om_middle',
      messageType: 'merge_forward',
      content: JSON.stringify({}),
      createTime: '1700000005',
    }),
  ];
  const middle = [
    childMessage({
      messageId: 'om_deeper',
      messageType: 'merge_forward',
      content: JSON.stringify({}),
      createTime: '1700000008',
    }),
    childMessage({
      messageId: 'om_leaf',
      content: { text: 'one-hop leaf' },
      createTime: '1700000009',
    }),
  ];
  const getMessage = async (messageId) => {
    if (messageId === 'om_root') return { code: 0, data: { items: outer } };
    if (messageId === 'om_middle') return { code: 0, data: { items: middle } };
    return { code: 0, data: { items: [
      childMessage({ messageId: 'om_inner', content: { text: 'two-hop leaf' }, createTime: '1700000010' }),
    ] } };
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 1,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /one-hop leaf/);
  assert.doesNotMatch(result.text, /two-hop leaf/);
});

test('expandMergeForward protects against cyclic references via the visited set', async () => {
  // om_root -> om_middle -> om_root again: the visited set must terminate
  // the walk instead of recursing forever. om_middle's child set contains
  // a text leaf plus a container pointing back at om_root.
  const outer = [
    childMessage({
      messageId: 'om_middle',
      messageType: 'merge_forward',
      content: JSON.stringify({}),
      createTime: '1700000005',
    }),
  ];
  const middle = [
    childMessage({
      messageId: 'om_leaf',
      content: { text: 'leaf before the cycle' },
      createTime: '1700000008',
    }),
    childMessage({
      messageId: 'om_root',
      messageType: 'merge_forward',
      content: JSON.stringify({}),
      createTime: '1700000010',
    }),
  ];
  const getMessage = async (messageId) => {
    if (messageId === 'om_root') return { code: 0, data: { items: outer } };
    if (messageId === 'om_middle') return { code: 0, data: { items: middle } };
    return { code: 0, data: { items: [] } };
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.length < 5000, 'cycle must not grow the transcript unboundedly');
  assert.match(result.text, /leaf before the cycle/);
  // The cycle terminates: om_root is never re-expanded as a container child.
  assert.doesNotMatch(result.text, /om_root/);
});

test('expandMergeForward enforces maxMessages and appends a truncation footer', async () => {
  const children = Array.from({ length: 5 }, (_, index) =>
    childMessage({
      messageId: `om_c${index}`,
      content: { text: `message ${index}` },
      createTime: String(1700000000 + index),
    }),
  );
  const getMessage = async () => ({ code: 0, data: { items: children } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxMessages: 2,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /\[合并转发聊天记录 · 2\/5 条\]/);
  assert.match(result.text, /message 0/);
  assert.match(result.text, /message 1/);
  assert.doesNotMatch(result.text, /message 2/);
  assert.match(result.text, /已截断/);
  assert.match(result.text, /仅展示前 2 条/);
});

test('expandMergeForward truncates per-item text at maxItemChars with a footer', async () => {
  const longText = 'x'.repeat(3000);
  const children = [
    childMessage({
      messageId: 'om_long',
      content: { text: longText },
      createTime: '1700000001',
    }),
  ];
  const getMessage = async () => ({ code: 0, data: { items: children } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxItemChars: 100,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.includes(`x`.repeat(100) + '…[已截断]'));
});

test('expandMergeForward caps total transcript length at maxTotalChars without splitting surrogate pairs', async () => {
  // Each entry carries an emoji (a UTF-16 surrogate pair) plus padding.
  const children = Array.from({ length: 20 }, (_, index) =>
    childMessage({
      messageId: `om_c${index}`,
      content: { text: `${'y'.repeat(200)} 😀${index}` },
      createTime: String(1700000000 + index),
    }),
  );
  const getMessage = async () => ({ code: 0, data: { items: children } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxTotalChars: 600,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.length <= 1200, 'total cap must hold');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result.text), 'no lone surrogate halves');
  assert.match(result.text, /已截断/);
});

test('sanitizeControlChars scrubs NUL/C0/C1 control characters but preserves newlines and tabs', () => {
  assert.equal(
    sanitizeControlChars('a\u0000b\u0001c\u007fd\u0008e\u001Bf\n\tg'),
    'abcdef\n\tg',
  );
  // C1 controls (0x80–0x9F) are scrubbed; Unicode line separators are kept.
  assert.equal(sanitizeControlChars('\u0085x'), 'x');
  assert.equal(sanitizeControlChars('a b'), 'a b');
  assert.equal(sanitizeControlChars(undefined), '');
  assert.equal(sanitizeControlChars(42), '');
});

test('expandMergeForward fails gracefully when im.message.get errors', async () => {
  const getMessage = async () => {
    throw new Error('network down');
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, false);
  assert.match(result.text, /^\[merge_forward: 展开失败 — /);
  assert.doesNotMatch(result.text, /network down\n/);
});

test('expandMergeForward fails gracefully when the API returns a non-zero code', async () => {
  const getMessage = async () => ({ code: 99991663, msg: 'permission denied' });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, false);
  assert.match(result.text, /\[merge_forward: 展开失败 — /);
});

test('expandMergeForward fails gracefully when there are no expandable children', async () => {
  const getMessage = async () => ({ code: 0, data: { items: [] } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, false);
  assert.match(result.text, /\[merge_forward: 展开失败 — /);
});

test('expandMergeForward tolerates alternative Feishu response shapes (data.messages, top-level items)', async () => {
  const children = [
    childMessage({ messageId: 'om_c1', content: { text: 'shape one' }, createTime: '1700000001' }),
  ];
  const getMessage = async (messageId) => {
    if (messageId === 'om_root') return { code: 0, data: { messages: children } };
    return { items: [] };
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /shape one/);
});

test('formatMergeForwardTranscript renders placeholders for empty children', () => {
  const text = formatMergeForwardTranscript([], {});
  assert.match(text, /\[合并转发聊天记录 · 0 条\]/);
});

test('defaults are the documented safe bounds', () => {
  assert.equal(DEFAULT_MERGE_FORWARD_MAX_DEPTH, 3);
  assert.equal(DEFAULT_MERGE_FORWARD_MAX_MESSAGES, 50);
  assert.equal(DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS, 2000);
  assert.equal(DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS, 12_000);
});

// --- Bridge integration tests --------------------------------------------

function makeFetch() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return { ok: true, status: 202, text: async () => '' };
  };
  return { calls, fetchImpl };
}

test('bridge expands merge_forward only after every security gate has passed', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let expandCalls = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: ['oc_other'] }),
    logger,
    fetchImpl,
    getMessage: async () => {
      expandCalls += 1;
      return { code: 0, data: { items: [] } };
    },
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'rejected_chat_not_allowlisted');
  assert.equal(expandCalls, 0, 'im.message.get must never run for an unauthorized chat');
  assert.equal(calls.length, 0);
});

test('bridge does not expand merge_forward for a sender outside the allowlist', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let expandCalls = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ allowedOpenIds: ['ou_someone_else'] }),
    logger,
    fetchImpl,
    getMessage: async () => {
      expandCalls += 1;
      return { code: 0, data: { items: [] } };
    },
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'rejected_not_allowlisted');
  assert.equal(expandCalls, 0, 'im.message.get must never run for an unauthorized sender');
  assert.equal(calls.length, 0);
});

test('bridge does not expand merge_forward for a duplicate event', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let expandCalls = 0;
  const dedupe = { checkAndAddMany: () => false, deleteMany: () => {}, remove: () => {} };
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    dedupe,
    fetchImpl,
    getMessage: async () => {
      expandCalls += 1;
      return { code: 0, data: { items: [] } };
    },
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'duplicate');
  assert.equal(expandCalls, 0, 'im.message.get must never run for a duplicate event');
  assert.equal(calls.length, 0);
});

test('bridge expands an authorized merge_forward and forwards the transcript', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const children = [
    childMessage({
      messageId: 'om_c1',
      content: { text: 'alpha' },
      createTime: '1700000001',
    }),
    childMessage({
      messageId: 'om_c2',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_1' }),
      createTime: '1700000002',
    }),
  ];
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    getMessage: async () => ({ code: 0, data: { items: children } }),
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /\[合并转发聊天记录 · 2 条\]/);
  assert.match(calls[0].body.text, /alpha/);
  assert.match(calls[0].body.text, /\[image\]/);
  assert.equal(calls[0].body.message_type, 'merge_forward');
});

test('bridge still forwards the webhook when expansion fails (fail-graceful)', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    getMessage: async () => {
      throw new Error('im.message.get timed out');
    },
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /\[merge_forward: 展开失败 — /);
});

test('bridge leaves non-merge_forward messages untouched (no expansion call)', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let expandCalls = 0;
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    getMessage: async () => {
      expandCalls += 1;
      return { code: 0, data: { items: [] } };
    },
  });

  const result = await handler({
    event_id: 'evt_text',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: 'om_t',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'plain text' }),
      mentions: [],
    },
  });

  assert.equal(result.status, 'forwarded');
  assert.equal(expandCalls, 0);
  assert.equal(calls[0].body.text, 'plain text');
});
