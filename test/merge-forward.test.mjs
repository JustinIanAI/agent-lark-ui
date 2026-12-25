/**
 * UX-003: inbound merge_forward auto-expansion.
 *
 * Fixtures mirror the REAL Feishu `im.message.get` response contract from
 * @larksuiteoapi/node-sdk 1.77.0: a flat `data.items` array (root container
 * first, then ALL descendants), each item carrying `msg_type`,
 * `body.content`, `sender.id` / `sender_type`, `create_time` and
 * `upper_message_id` pointing at its direct parent.
 *
 * Covers: chronological transcript building, upper_message_id depth
 * semantics, cycle protection, strict bounds (incl. maxTotalChars on every
 * branch), the real timeout guard, non-zero API codes, and secret-redacted
 * surrogate-safe failure reasons. Plus the bridge integration invariant:
 * im.message.get MUST only be called after every inbound security gate has
 * passed, with a fail-graceful fallback so the webhook still delivers.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expandMergeForward,
  formatMergeForwardTranscript,
  normalizeMessageItem,
  isApiSuccess,
  safeReason,
  sanitizeControlChars,
  safeSlice,
  DEFAULT_MERGE_FORWARD_MAX_DEPTH,
  DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
  DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
  DEFAULT_MERGE_FORWARD_TIMEOUT_MS,
  DEFAULT_MERGE_FORWARD_MAX_CONCURRENCY,
} from '../src/merge-forward.mjs';
import { createIncomingHandler } from '../src/bridge.mjs';
import { createLogger } from '../src/logger.mjs';

const WEBHOOK_URL = 'https://agent.example.com/api/hooks/lark/top-secret-token';
const SECRET_TOKEN = 'sk-live-abcdef0123456789';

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

/**
 * REAL-SHAPED im.message.get item: msg_type / body.content / sender.id /
 * upper_message_id. `upper` defaults to the parent id so fixtures read
 * naturally; legacy event-shaped fields are still accepted by the module.
 */
function apiItem({
  id,
  msgType = 'text',
  content = { text: '' },
  sender = 'ou_child',
  createTime = '1700000000',
  upper = null,
  overrides = {},
}) {
  return {
    id,
    msg_type: msgType,
    body: { content: typeof content === 'string' ? content : JSON.stringify(content) },
    sender: { id: sender, id_type: 'open_id', sender_type: 'user' },
    create_time: String(createTime),
    ...(upper === null ? {} : { upper_message_id: upper }),
    ...overrides,
  };
}

/** Wrap real-shaped items in the im.message.get response envelope. */
function apiResponse(items, { code = 0 } = {}) {
  return { code, data: { items } };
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

test('normalizeMessageItem maps the real im.message.get field contract', () => {
  const normalized = normalizeMessageItem(
    apiItem({ id: 'om_c1', content: { text: 'hello' }, sender: 'ou_alice' }),
  );
  assert.equal(normalized.message_id, 'om_c1');
  assert.equal(normalized.message_type, 'text');
  assert.equal(normalized.content, '{"text":"hello"}');
  assert.equal(normalized.sender.open_id, 'ou_alice');
  assert.equal(normalized.create_time, '1700000000');

  // Legacy event-shaped items keep working.
  const legacy = normalizeMessageItem({
    message_id: 'om_legacy',
    message_type: 'text',
    content: '{"text":"old"}',
    sender: { sender_id: { open_id: 'ou_old' } },
  });
  assert.equal(legacy.message_id, 'om_legacy');
  assert.equal(legacy.sender.open_id, 'ou_old');
  assert.equal(legacy.upper_message_id, null);

  assert.equal(normalizeMessageItem(null), null);
  assert.equal(normalizeMessageItem({}), null);
});

test('isApiSuccess treats code 0 and codeless shapes as success', () => {
  assert.equal(isApiSuccess(apiResponse([])), true);
  assert.equal(isApiSuccess({ data: { items: [] } }), true);
  assert.equal(isApiSuccess({ code: 0, data: { items: [] } }), true);
  assert.equal(isApiSuccess({ code: 99991663, data: { items: [] } }), false);
  assert.equal(isApiSuccess({ code: 1 }), false);
  assert.equal(isApiSuccess(null), false);
});

test('expandMergeForward consumes the REAL response shape (msg_type/body/sender.id)', async () => {
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({
      id: 'om_c2',
      content: { text: 'second' },
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({
      id: 'om_c1',
      content: { text: 'first' },
      upper: 'om_root',
      createTime: 1700000001,
    }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.messageIds,
    ['om_c1', 'om_c2'],
    'root container must never be duplicated into the transcript',
  );
  assert.match(result.text, /^\[合并转发聊天记录 · 2 条\]$/m);
  assert.match(result.text, /\[1\] \(depth 1\) ou_child \(text\): first/);
  assert.match(result.text, /\[2\] \(depth 1\) ou_child \(text\): second/);
  assert.doesNotMatch(result.text, /om_root/);
});

test('expandMergeForward renders post rich text and clean placeholders for non-text children', async () => {
  const items = [
    apiItem({
      id: 'om_post',
      msgType: 'post',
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
      upper: 'om_root',
      createTime: 1700000001,
    }),
    apiItem({
      id: 'om_img',
      msgType: 'image',
      content: { image_key: 'img_1' },
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({
      id: 'om_file',
      msgType: 'file',
      content: { file_key: 'file_1' },
      upper: 'om_root',
      createTime: 1700000003,
    }),
    apiItem({
      id: 'om_card',
      msgType: 'interactive',
      content: { schema: '2.0' },
      upper: 'om_root',
      createTime: 1700000004,
    }),
    apiItem({
      id: 'om_unknown',
      msgType: 'share_chat',
      content: {},
      upper: 'om_root',
      createTime: 1700000005,
    }),
  ];
  const getMessage = async () => apiResponse(items);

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

test('upper_message_id hierarchy: maxDepth caps real flat-tree depth', async () => {
  // root → A(leaf) / B(container) → C → D → E. With maxDepth 1 only depth-1
  // leaves (A) are in scope; C (depth 2), D and E are beyond the bound and
  // must NOT appear — and B must not trigger a redundant getMessage call.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({ id: 'om_D', content: { text: 'D leaf' }, upper: 'om_C', createTime: 1700000004 }),
    apiItem({ id: 'om_E', content: { text: 'E leaf' }, upper: 'om_D', createTime: 1700000005 }),
  ];
  const calls = [];
  const getMessage = async (messageId) => {
    calls.push(messageId);
    return apiResponse(items);
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 1,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /A leaf/);
  assert.doesNotMatch(result.text, /C leaf/, 'depth 2 must be beyond maxDepth 1');
  assert.doesNotMatch(result.text, /D leaf/, 'depth 3 must be beyond maxDepth 1');
  assert.doesNotMatch(result.text, /E leaf/, 'depth 4 must be beyond maxDepth 1');
  assert.deepEqual(calls, ['om_root'], 'already-returned subtrees need no extra calls');
});

test('maxDepth 2 admits depth-2 leaves and still caps depth 3', async () => {
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({ id: 'om_D', content: { text: 'D leaf' }, upper: 'om_C', createTime: 1700000004 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 2,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /A leaf/);
  assert.match(result.text, /C leaf/);
  assert.doesNotMatch(result.text, /D leaf/, 'depth 3 must be beyond maxDepth 2');
});

test('depth 1..maxDepth all expand via upper_message_id (no visited pre-marking)', async () => {
  // root → A → B → E with maxDepth 3: every level expands; each leaf is
  // labeled with its real depth. Previously B was marked visited at enqueue
  // time and depth 2+ never expanded.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({
      id: 'om_A',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000001,
    }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_A',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_E', content: { text: 'deep leaf' }, upper: 'om_B', createTime: 1700000003 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 3,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /deep leaf/);
  assert.match(result.text, /\(depth 3\)/, 'E sits three hops below the root');
  assert.doesNotMatch(result.text, /\(depth 4\)/);
});

test('expandMergeForward protects against cyclic upper_message_id references', async () => {
  // om_root → om_middle → om_root again: the ancestor guard must terminate
  // the walk instead of recursing forever.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({
      id: 'om_middle',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000005,
    }),
    apiItem({
      id: 'om_leaf',
      content: { text: 'leaf before the cycle' },
      upper: 'om_middle',
      createTime: 1700000008,
    }),
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_middle',
      createTime: 1700000010,
    }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.length < 5000, 'cycle must not grow the transcript unboundedly');
  assert.match(result.text, /leaf before the cycle/);
  assert.doesNotMatch(result.text, /om_root/, 'the cycle must terminate');
});

test('expandMergeForward enforces maxMessages and appends a truncation footer', async () => {
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    ...Array.from({ length: 5 }, (_, index) =>
      apiItem({
        id: `om_c${index}`,
        content: { text: `message ${index}` },
        upper: 'om_root',
        createTime: 1700000001 + index,
      }),
    ),
  ];
  const getMessage = async () => apiResponse(items);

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
});

test('expandMergeForward truncates per-item text at maxItemChars with a footer', async () => {
  const longText = 'x'.repeat(3000);
  const items = [
    apiItem({
      id: 'om_long',
      content: { text: longText },
      upper: 'om_root',
      createTime: 1700000001,
    }),
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxItemChars: 100,
  });

  assert.equal(result.ok, true);
  assert.ok(result.text.includes(`x`.repeat(100) + '…[已截断]'));
});

test('maxTotalChars is strictly enforced on the maxMessages branch, footer included', async () => {
  // 51 messages × 500 chars with maxMessages 50 / maxTotalChars 1000:
  // the FINAL delivered string (truncation footer included) must never
  // exceed 1000 UTF-16 code units.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    ...Array.from({ length: 51 }, (_, index) =>
      apiItem({
        id: `om_c${index}`,
        content: { text: `m${index}:${'y'.repeat(500)}` },
        upper: 'om_root',
        createTime: 1700000001 + index,
      }),
    ),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxMessages: 50,
    maxTotalChars: 1000,
  });

  assert.equal(result.ok, true);
  assert.ok(
    result.text.length <= 1000,
    `final string must stay within maxTotalChars (got ${result.text.length})`,
  );
  assert.match(result.text, /已截断/);
});

test('maxTotalChars is strictly enforced on the per-item branch, footer included', async () => {
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    ...Array.from({ length: 10 }, (_, index) =>
      apiItem({
        id: `om_c${index}`,
        content: { text: `${'y'.repeat(300)} 😀${index}` },
        upper: 'om_root',
        createTime: 1700000001 + index,
      }),
    ),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxTotalChars: 600,
  });

  assert.equal(result.ok, true);
  assert.ok(
    result.text.length <= 600,
    `final string must stay within maxTotalChars (got ${result.text.length})`,
  );
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result.text), 'no lone surrogate halves');
  assert.match(result.text, /已截断/);
});

test('expandMergeForward fails fast on a genuinely hung im.message.get (real timeout guard)', async () => {
  // A NEVER-resolving getMessage must reject after the deadline instead of
  // blocking the bridge forever; the timer is cleaned up afterwards.
  const hangs = () => new Promise(() => {}); // never resolves
  const started = Date.now();
  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage: hangs,
    timeoutMs: 50,
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.match(result.text, /^\[merge_forward: 展开失败 — /);
  assert.match(result.text, /timed out/);
  assert.ok(elapsed < 5000, `must fail at the deadline, not hang (took ${elapsed}ms)`);
});

test('expandMergeForward fails gracefully when im.message.get rejects', async () => {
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

test('non-zero Feishu API code is an error even when data.items is present', async () => {
  const items = [
    apiItem({
      id: 'om_c1',
      content: { text: 'should never be delivered' },
      upper: 'om_root',
      createTime: 1700000001,
    }),
  ];
  const getMessage = async () => ({ code: 99991663, msg: 'permission denied', data: { items } });

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, false);
  assert.match(result.text, /\[merge_forward: 展开失败 — /);
  assert.match(result.text, /99991663/);
  assert.doesNotMatch(result.text, /should never be delivered/);
});

test('expandMergeForward fails gracefully when there are no expandable children', async () => {
  const getMessage = async () => apiResponse([]);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, false);
  assert.match(result.text, /\[merge_forward: 展开失败 — /);
});

test('nested containers missing from the flat response are fetched once, depth-bounded', async () => {
  // The root response carries only A; B is a merge_forward whose subtree the
  // API did NOT return, so exactly one extra getMessage call is required and
  // its children land at depth 2.
  const rootItems = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({
      id: 'om_A',
      content: { text: 'A leaf' },
      upper: 'om_root',
      createTime: 1700000001,
    }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
  ];
  const bItems = [
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_B', createTime: 1700000003 }),
  ];
  const calls = [];
  const getMessage = async (messageId) => {
    calls.push(messageId);
    if (messageId === 'om_root') return apiResponse(rootItems);
    if (messageId === 'om_B') return apiResponse(bItems);
    return apiResponse([]);
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 3,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /A leaf/);
  assert.match(result.text, /C leaf/);
  assert.match(result.text, /\(depth 2\)/);
  assert.deepEqual(calls, ['om_root', 'om_B']);
});

test('a failing nested container call is skipped, never fatal', async () => {
  const rootItems = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'kept leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
  ];
  const getMessage = async (messageId) => {
    if (messageId === 'om_root') return apiResponse(rootItems);
    throw new Error('nested call failed');
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /kept leaf/);
  assert.doesNotMatch(result.text, /展开失败/);
});

test('safeReason redacts configured secrets and truncates surrogate-safely', () => {
  const redact = (text) => text.replaceAll(SECRET_TOKEN, '[redacted]');
  const reason = safeReason(new Error(`failed auth header Bearer ${SECRET_TOKEN}`), redact);

  assert.doesNotMatch(reason, new RegExp(SECRET_TOKEN), 'secrets must never reach the fallback');
  assert.match(reason, /\[redacted\]/);

  // An emoji straddling the 120-code-unit cut must not split its surrogate pair.
  const emojiAtCut = new Error(`x`.repeat(119) + ' 😀tail');
  const truncated = safeReason(emojiAtCut, redact);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(truncated), 'no lone surrogate halves');
  assert.ok(truncated.length <= 120);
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
});

test('safeSlice never splits surrogate pairs', () => {
  assert.equal(safeSlice('😀abc', 2), '😀');
  assert.equal(safeSlice('abc😀', 3), 'abc');
  assert.equal(safeSlice('abc', 10), 'abc');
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
  assert.equal(DEFAULT_MERGE_FORWARD_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_MERGE_FORWARD_MAX_CONCURRENCY, 4);
});

test('Round 2 P1: a parent appearing AFTER its children keeps depth semantics', async () => {
  // root → A(leaf, t1) / B(container, t100) → E(leaf, t2, upper=B). Sorted
  // by time, E would precede B; the tree must be built FIRST on the
  // unsorted array so E stays at depth 2 and maxDepth 1 hides it.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_E',
      content: { text: 'E leaf' },
      upper: 'om_B',
      createTime: 1700000002,
    }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000100,
    }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 1,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /A leaf/);
  assert.doesNotMatch(result.text, /E leaf/, 'depth-2 leaf must be hidden by maxDepth 1');
});

test('Round 2 P1: nested sibling containers keep chronological order (pre-order)', async () => {
  // root → A(t1), B(t2)→B1(t3), C(t4)→C1(t5). Chronological pre-order must
  // emit A, B1, C1 — the LIFO reversal bug emitted A, C1, B1.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({
      id: 'om_C',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000004,
    }),
    apiItem({ id: 'om_C1', content: { text: 'C1 leaf' }, upper: 'om_C', createTime: 1700000005 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  const order = result.messageIds;
  assert.deepEqual(order, ['om_A', 'om_B1', 'om_C1']);
});

test('Round 2 P1: maxMessages capping keeps the EARLIEST messages in order', async () => {
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({
      id: 'om_C',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000004,
    }),
    apiItem({ id: 'om_C1', content: { text: 'C1 leaf' }, upper: 'om_C', createTime: 1700000005 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxMessages: 2,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, ['om_A', 'om_B1'], 'earliest messages win the cap');
});

test('Round 3 P1: true recursive pre-order DFS — ContainerB expands before C', async () => {
  // Visiting [A, ContainerB, C]: pre-order DFS must expand ContainerB's
  // subtree (B1) IMMEDIATELY before visiting C, so output order is
  // [A, B1, C] — BFS/FIFO would emit [A, C, B1].
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_root', createTime: 1700000004 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, ['om_A', 'om_B1', 'om_C'], 'pre-order: B1 before C');
});

test('Round 3 P1: maxMessages=2 on [A, ContainerB(B1), C] selects [A, B1], never [A, C, B1]', async () => {
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_root', createTime: 1700000004 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxMessages: 2,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, ['om_A', 'om_B1'], 'cap must select A then B1');
  assert.doesNotMatch(result.text, /C leaf/);
});

test('Round 3 P2: truncation footer appears when more leaves are dropped after the cap', async () => {
  // 3 leaves with maxMessages 2: the third leaf (C) is dropped, so the
  // truncation footer MUST appear even though leaves.length === maxMessages.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_root', createTime: 1700000004 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxMessages: 2,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /已截断/, 'footer must not be omitted when leaves were dropped');
  assert.match(result.text, /共 3 条/);
});

test('Round 3 P2: truncation footer counts leaves inside unvisited containers at cap', async () => {
  // maxMessages 2, but ContainerB holds TWO leaves (B1, B2): after the cap
  // is reached at B1, B2 is still dropped, so the footer must report 3 total.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000003 }),
    apiItem({ id: 'om_B2', content: { text: 'B2 leaf' }, upper: 'om_B', createTime: 1700000004 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxMessages: 2,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, ['om_A', 'om_B1']);
  assert.match(result.text, /已截断/, 'B2 was dropped; the footer must appear');
  assert.match(result.text, /共 3 条/);
});

test('Round 2 P1: fetch-path containers expand by real depth inside maxDepth', async () => {
  // maxDepth 2: root response carries A(leaf) + B(container); fetching B
  // yields C(container) → E(leaf). E's real depth is 3, so maxDepth 2 must
  // hide it, and C must not be fetched further.
  const rootItems = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
  ];
  const bItems = [
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000002,
    }),
    apiItem({
      id: 'om_C',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_B',
      createTime: 1700000003,
    }),
    apiItem({ id: 'om_E', content: { text: 'E leaf' }, upper: 'om_C', createTime: 1700000004 }),
  ];
  const calls = [];
  const getMessage = async (messageId) => {
    calls.push(messageId);
    if (messageId === 'om_root') return apiResponse(rootItems);
    if (messageId === 'om_B') return apiResponse(bItems);
    return apiResponse([]);
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 2,
  });

  assert.equal(result.ok, true);
  assert.doesNotMatch(result.text, /E leaf/, 'real depth 3 must be hidden by maxDepth 2');
  assert.deepEqual(calls, ['om_root', 'om_B'], 'each container fetched exactly once');
});

test('Round 2 P2: containers never count toward maxMessages or the truncation counter', async () => {
  // root → B(container) → C(leaf): one real leaf message. The header must
  // read "1 条" with NO truncation footer — containers are not messages.
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({
      id: 'om_B',
      msgType: 'merge_forward',
      content: {},
      upper: 'om_root',
      createTime: 1700000002,
    }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_B', createTime: 1700000003 }),
  ];
  const getMessage = async () => apiResponse(items);

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
  });

  assert.equal(result.ok, true);
  assert.match(result.text, /\[合并转发聊天记录 · 1 条\]/);
  assert.doesNotMatch(result.text, /已截断/, 'no truncation when nothing was capped');
});

test('Round 2 P2: tiny maxTotalChars 1..5 never exceeds the bound', async () => {
  for (const budget of [1, 2, 3, 4, 5, 6]) {
    const items = [
      apiItem({
        id: 'om_root',
        msgType: 'merge_forward',
        content: {},
        createTime: 1700000000,
      }),
      apiItem({
        id: 'om_c1',
        content: { text: 'abcdefghij' },
        upper: 'om_root',
        createTime: 1700000001,
      }),
    ];
    const getMessage = async () => apiResponse(items);

    const result = await expandMergeForward({
      message: mergeForwardEvent().message,
      getMessage,
      maxTotalChars: budget,
    });

    assert.equal(
      result.ok,
      true,
      `budget ${budget} must still expand (leaf present)`,
    );
    assert.ok(
      result.text.length <= budget,
      `final length must never exceed maxTotalChars=${budget} (got ${result.text.length})`,
    );
  }
});

test('BFS prefetch fetches missing depth-1 siblings and depth-2 cousins concurrently within maxConcurrency', async () => {
  const responses = new Map();
  const rootItems = [
    apiItem({ id: 'om_root', msgType: 'merge_forward', content: {}, createTime: 1700000000 }),
  ];
  let ts = 1700000001;
  const expectedIds = [];
  for (let i = 1; i <= 4; i += 1) {
    const bId = `om_B${i}`;
    rootItems.push(
      apiItem({ id: bId, msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: ts++ }),
    );
    const bItems = [
      apiItem({ id: bId, msgType: 'merge_forward', content: {}, createTime: ts }),
    ];
    for (let j = 1; j <= 2; j += 1) {
      const cId = `om_C${i}_${j}`;
      const leafId = `om_L${i}_${j}`;
      expectedIds.push(leafId);
      bItems.push(
        apiItem({ id: cId, msgType: 'merge_forward', content: {}, upper: bId, createTime: ts++ }),
      );
      responses.set(cId, [
        apiItem({ id: cId, msgType: 'merge_forward', content: {}, createTime: ts }),
        apiItem({ id: leafId, content: { text: `leaf ${i}.${j}` }, upper: cId, createTime: ts++ }),
      ]);
    }
    responses.set(bId, bItems);
  }
  responses.set('om_root', rootItems);

  const delayMs = 35;
  const maxConcurrency = 3;
  let inFlight = 0;
  let peakDepth1 = 0;
  let peakDepth2 = 0;
  let peakOverall = 0;
  const calls = [];

  const getMessage = async (messageId) => {
    calls.push(messageId);
    inFlight += 1;
    peakOverall = Math.max(peakOverall, inFlight);
    if (messageId.startsWith('om_B')) peakDepth1 = Math.max(peakDepth1, inFlight);
    if (messageId.startsWith('om_C')) peakDepth2 = Math.max(peakDepth2, inFlight);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    inFlight -= 1;
    return apiResponse(responses.get(messageId) ?? []);
  };

  const started = Date.now();
  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 3,
    maxConcurrency,
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, expectedIds);
  assert.equal(calls.length, 13, 'root + 4 siblings + 8 cousins fetched once each');
  assert.equal(
    peakDepth1,
    maxConcurrency,
    'depth-1 sibling containers must fetch concurrently up to maxConcurrency (fails if serial)',
  );
  assert.equal(
    peakDepth2,
    maxConcurrency,
    'depth-2 cousin containers must fetch concurrently up to maxConcurrency (fails if serial)',
  );
  assert.ok(
    peakOverall <= maxConcurrency,
    `in-flight concurrency must never exceed maxConcurrency=${maxConcurrency} (got ${peakOverall})`,
  );
  // Serial execution of 13 calls * 35ms would take >= 455ms; bounded waves (1 + 2 + 3 = 6 waves)
  // take ~210ms.
  assert.ok(
    elapsed < 13 * delayMs,
    `concurrent prefetch should finish faster than serial sum (took ${elapsed}ms)`,
  );
});

test('BFS prefetch preserves pre-order [A, B1, C], maxDepth, maxMessages, cycle guards, and partial failure skipping under out-of-order resolution', async () => {
  const rootItems = [
    apiItem({ id: 'om_root', msgType: 'merge_forward', content: {}, createTime: 1700000000 }),
    apiItem({ id: 'om_A', content: { text: 'A leaf' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({ id: 'om_B', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000002 }),
    apiItem({ id: 'om_C', content: { text: 'C leaf' }, upper: 'om_root', createTime: 1700000003 }),
    apiItem({ id: 'om_D_err', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000004 }),
    apiItem({ id: 'om_E_code', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000005 }),
    apiItem({ id: 'om_F', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000006 }),
  ];
  const bItems = [
    apiItem({ id: 'om_B', msgType: 'merge_forward', content: {}, createTime: 1700000002 }),
    apiItem({ id: 'om_B1', content: { text: 'B1 leaf' }, upper: 'om_B', createTime: 1700000010 }),
    // Cyclic reference back to root; must be ignored without re-fetching or looping.
    apiItem({ id: 'om_root', msgType: 'merge_forward', content: {}, upper: 'om_B', createTime: 1700000011 }),
    // Depth-2 container whose child container sits at depth 3 (maxDepth): must not be fetched.
    apiItem({ id: 'om_B_sub', msgType: 'merge_forward', content: {}, upper: 'om_B', createTime: 1700000012 }),
  ];
  const bSubItems = [
    apiItem({ id: 'om_B_sub', msgType: 'merge_forward', content: {}, createTime: 1700000012 }),
    apiItem({ id: 'om_B2', content: { text: 'B2 leaf' }, upper: 'om_B_sub', createTime: 1700000013 }),
    apiItem({ id: 'om_B_too_deep', msgType: 'merge_forward', content: {}, upper: 'om_B_sub', createTime: 1700000014 }),
  ];
  const fItems = [
    apiItem({ id: 'om_F', msgType: 'merge_forward', content: {}, createTime: 1700000006 }),
    apiItem({ id: 'om_F1', content: { text: 'F1 leaf' }, upper: 'om_F', createTime: 1700000020 }),
  ];

  const makeGetMessage = (calls) => async (messageId) => {
    calls.push(messageId);
    if (messageId === 'om_root') return apiResponse(rootItems);
    // Resolve om_F much faster than om_B so responses merge out of chronological order.
    if (messageId === 'om_B') {
      await new Promise((resolve) => setTimeout(resolve, 45));
      return apiResponse(bItems);
    }
    if (messageId === 'om_F') {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return apiResponse(fItems);
    }
    if (messageId === 'om_D_err') {
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('transient nested error');
    }
    if (messageId === 'om_E_code') {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { code: 99991663, msg: 'forbidden', data: { items: [] } };
    }
    if (messageId === 'om_B_sub') {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return apiResponse(bSubItems);
    }
    return apiResponse([]);
  };

  const callsFull = [];
  const full = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage: makeGetMessage(callsFull),
    maxDepth: 3,
  });

  assert.equal(full.ok, true);
  assert.deepEqual(
    full.messageIds,
    ['om_A', 'om_B1', 'om_B2', 'om_C', 'om_F1'],
    'out-of-order resolution must still yield exact pre-order [A, B1, B2, C, F1]',
  );
  assert.ok(!callsFull.includes('om_B_too_deep'), 'depth >= maxDepth container must never be fetched');
  assert.equal(callsFull.filter((id) => id === 'om_root').length, 1, 'cyclic reference must not re-fetch root');

  const callsCapped = [];
  const capped = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage: makeGetMessage(callsCapped),
    maxDepth: 3,
    maxMessages: 2,
  });

  assert.equal(capped.ok, true);
  assert.deepEqual(capped.messageIds, ['om_A', 'om_B1'], 'maxMessages cap selects earliest pre-order leaves');
  assert.match(capped.text, /\[合并转发聊天记录 · 2\/5 条\]/);
  assert.match(capped.text, /共 5 条/);
});

test('BFS prefetch stops scheduling new getMessage calls once timeoutMs budget expires', async () => {
  const rootItems = [
    apiItem({ id: 'om_root', msgType: 'merge_forward', content: {}, createTime: 1700000000 }),
    apiItem({ id: 'om_A', content: { text: 'root leaf kept' }, upper: 'om_root', createTime: 1700000001 }),
    apiItem({ id: 'om_B1', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000002 }),
    apiItem({ id: 'om_B2', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000003 }),
    apiItem({ id: 'om_B3', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000004 }),
  ];
  const timeoutMs = 45;
  const calls = [];
  const getMessage = async (messageId) => {
    calls.push(messageId);
    if (messageId === 'om_root') return apiResponse(rootItems);
    // Stall comfortably past the shared timeoutMs budget on the first nested
    // container so the deadline timer (not an early resolve) ends the fetch.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs * 5);
      timer.unref?.();
    });
    return apiResponse([]);
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    timeoutMs,
    maxConcurrency: 1,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, ['om_A']);
  assert.deepEqual(
    calls,
    ['om_root', 'om_B1'],
    'expired budget must stop workers from launching om_B2 or om_B3',
  );
});

test('BFS prefetch skips already-populated containers while still fetching missing depth-2 descendants', async () => {
  const rootItems = [
    apiItem({ id: 'om_root', msgType: 'merge_forward', content: {}, createTime: 1700000000 }),
    apiItem({ id: 'om_A', msgType: 'merge_forward', content: {}, upper: 'om_root', createTime: 1700000001 }),
    apiItem({ id: 'om_A_sub', msgType: 'merge_forward', content: {}, upper: 'om_A', createTime: 1700000002 }),
  ];
  const aSubItems = [
    apiItem({ id: 'om_A_sub', msgType: 'merge_forward', content: {}, createTime: 1700000002 }),
    apiItem({ id: 'om_leaf', content: { text: 'nested depth-3 leaf' }, upper: 'om_A_sub', createTime: 1700000003 }),
  ];
  const calls = [];
  const getMessage = async (messageId) => {
    calls.push(messageId);
    if (messageId === 'om_root') return apiResponse(rootItems);
    if (messageId === 'om_A_sub') return apiResponse(aSubItems);
    return apiResponse([]);
  };

  const result = await expandMergeForward({
    message: mergeForwardEvent().message,
    getMessage,
    maxDepth: 3,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messageIds, ['om_leaf']);
  assert.match(result.text, /\(depth 3\)/);
  assert.deepEqual(
    calls,
    ['om_root', 'om_A_sub'],
    'populated om_A must not be fetched, while its missing depth-2 child om_A_sub is fetched once',
  );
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
      return apiResponse([]);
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
      return apiResponse([]);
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
      return apiResponse([]);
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
  const items = [
    apiItem({
      id: 'om_root',
      msgType: 'merge_forward',
      content: {},
      createTime: 1700000000,
    }),
    apiItem({
      id: 'om_c1',
      content: { text: 'alpha' },
      upper: 'om_root',
      createTime: 1700000001,
    }),
    apiItem({
      id: 'om_c2',
      msgType: 'image',
      content: { image_key: 'img_1' },
      upper: 'om_root',
      createTime: 1700000002,
    }),
  ];
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    getMessage: async () => apiResponse(items),
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /\[合并转发聊天记录 · 2 条\]/);
  assert.match(calls[0].body.text, /alpha/);
  assert.match(calls[0].body.text, /\[image\]/);
  assert.equal(calls[0].body.message_type, 'merge_forward');
});

test('bridge redacts configured secrets from expansion failure reasons', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    getMessage: async () => {
      // The configured app secret leaks into a synthetic SDK error.
      throw new Error(`upstream rejected app secret app-secret-value`);
    },
  });

  const result = await handler(mergeForwardEvent());

  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /\[merge_forward: 展开失败 — /);
  assert.doesNotMatch(
    calls[0].body.text,
    /app-secret-value/,
    'configured secrets must never reach the webhook',
  );
  assert.match(calls[0].body.text, /\[REDACTED\]/);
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
      return apiResponse([]);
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
