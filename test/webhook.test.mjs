import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WEBHOOK_FORMATS,
  WebhookError,
  buildIncomingMessagePayload,
  formatWebhookPayload,
  forwardWebhook,
  resolveWebhookAdapter,
} from '../src/adapters/webhook.mjs';
import {
  buildCardActionText,
  formatOrcaInboundPayload,
  orcaInboundAdapter,
} from '../src/adapters/orca-inbound.mjs';

const MESSAGE = {
  chat_id: 'oc_chat',
  chat_type: 'group',
  message_id: 'om_msg',
  root_id: 'om_root',
  parent_id: 'om_parent',
  message_type: 'text',
};

const CARD_ACTION = {
  event_type: 'card.action.trigger',
  protocol: 'agent_hitl_v1',
  request_id: 'req_1',
  source_bot: 'router',
  goal_id: 'goal_1',
  item_id: 17,
  choice_id: 'approve',
  choice_label: '✅ 批准',
  choice_payload: null,
  input_text: 'LGTM',
  operator_open_id: 'ou_user',
  event_id: 'evt_1',
  triggered_at: '2026-12-15T14:32:05.000Z',
};

test('buildIncomingMessagePayload emits the clean generic shape', () => {
  const payload = buildIncomingMessagePayload({
    message: MESSAGE,
    senderOpenId: 'ou_user',
    text: 'hello',
    receivedAt: '2026-01-01T00:00:00.000Z',
  });

  assert.deepEqual(payload, {
    event_type: 'im.message.receive_v1',
    sender_open_id: 'ou_user',
    chat_id: 'oc_chat',
    chat_type: 'group',
    message_id: 'om_msg',
    root_id: 'om_root',
    parent_id: 'om_parent',
    message_type: 'text',
    text: 'hello',
    received_at: '2026-01-01T00:00:00.000Z',
  });
});

test('generic adapter passes the structured agent_hitl_v1 payload through unchanged', () => {
  const formatted = formatWebhookPayload(CARD_ACTION, 'generic', {
    messageId: 'om_msg',
    chatId: 'oc_chat',
  });
  assert.deepEqual(formatted, CARD_ACTION);
  assert.equal('text' in formatted, false);
  assert.equal('chat_id' in formatted, false);
});

test('orca-inbound adapter keeps generic card fields and adds Feishu pick fields', () => {
  const formatted = formatWebhookPayload(CARD_ACTION, 'orca-inbound', {
    messageId: 'om_msg',
    chatId: 'oc_chat',
  });

  assert.equal(formatted.protocol, 'agent_hitl_v1');
  assert.equal(formatted.request_id, 'req_1');
  assert.equal(formatted.choice_id, 'approve');
  assert.equal(formatted.operator_open_id, 'ou_user');
  assert.equal(formatted.sender_open_id, 'ou_user');
  assert.equal(formatted.chat_id, 'oc_chat');
  assert.equal(formatted.message_id, 'om_msg');
  assert.equal(formatted.root_id, 'om_msg');
  assert.equal(formatted.text, buildCardActionText(CARD_ACTION));
  assert.match(formatted.text, /^\[agent_hitl_v1\] request_id=req_1 item=17 choice=approve \(✅ 批准\) \| note: LGTM$/);
});

test('orca-inbound adapter formats incoming Feishu inbound message payloads', () => {
  const generic = buildIncomingMessagePayload({
    message: MESSAGE,
    senderOpenId: 'ou_user',
    text: 'hello',
    receivedAt: '2026-01-01T00:00:00.000Z',
  });
  const formatted = formatWebhookPayload(generic, 'orca-inbound');

  assert.deepEqual(formatted, {
    chat_id: 'oc_chat',
    chat_type: 'group',
    message_id: 'om_msg',
    root_id: 'om_root',
    parent_id: 'om_parent',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello',
    received_at: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(Object.keys(formatted), [
    'chat_id',
    'chat_type',
    'message_id',
    'root_id',
    'parent_id',
    'sender_open_id',
    'message_type',
    'text',
    'received_at',
  ]);
});

test('adapter registry exposes generic and orca-inbound formats', () => {
  assert.equal(WEBHOOK_FORMATS.includes('generic'), true);
  assert.equal(WEBHOOK_FORMATS.includes('orca-inbound'), true);
  assert.equal(resolveWebhookAdapter('generic').name, 'generic');
  assert.equal(resolveWebhookAdapter('orca-inbound').name, 'orca-inbound');
  assert.equal(orcaInboundAdapter.format, formatOrcaInboundPayload);
  assert.throws(
    () => resolveWebhookAdapter('nope'),
    (error) => error instanceof WebhookError && /Unknown webhook format/.test(error.message),
  );
});

test('forwardWebhook posts JSON with adapter formatting and a timeout signal', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 202, text: async () => '' };
  };

  const result = await forwardWebhook({
    url: 'https://agent.example.com/hook/token',
    payload: CARD_ACTION,
    format: 'orca-inbound',
    context: { messageId: 'om_msg', chatId: 'oc_chat' },
    fetchImpl,
    timeoutMs: 1234,
  });

  assert.deepEqual(result, { status: 202, body: '' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://agent.example.com/hook/token');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
  assert.equal(calls[0].options.headers['user-agent'], 'agent-lark-ui/0.2.0');
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.message_id, 'om_msg');
  assert.equal(sent.chat_id, 'oc_chat');
  assert.equal(sent.request_id, 'req_1');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test('forwardWebhook throws WebhookError on a non-2xx response and scrubs tokens', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 500,
    text: async () => 'server exploded token=top-secret-token',
  });

  await assert.rejects(
    forwardWebhook({
      url: 'https://agent.example.com/hook/top-secret-token',
      payload: {},
      fetchImpl,
    }),
    (error) => {
      assert.ok(error instanceof WebhookError);
      assert.equal(error.status, 500);
      assert.match(error.message, /HTTP 500/);
      assert.match(error.message, /server exploded/);
      // Neither the full URL nor a token echoed alone may leak.
      assert.equal(error.message.includes('/hook/top-secret-token'), false);
      assert.equal(error.message.includes('top-secret-token'), false);
      return true;
    },
  );
});

test('forwardWebhook redacts the webhook URL from network errors', async () => {
  const url = 'https://agent.example.com/hook/secret-token';
  const fetchImpl = async () => {
    throw new Error(`connect ECONNREFUSED ${url}`);
  };

  await assert.rejects(
    forwardWebhook({ url, payload: {}, fetchImpl }),
    (error) => {
      assert.ok(error instanceof WebhookError);
      assert.equal(error.message.includes('secret-token'), false);
      assert.match(error.message, /network error|ECONNREFUSED/);
      return true;
    },
  );
});

test('forwardWebhook maps TimeoutError to a clear message', async () => {
  const fetchImpl = async () => {
    const error = new Error('The operation was aborted');
    error.name = 'TimeoutError';
    throw error;
  };

  await assert.rejects(
    forwardWebhook({ url: 'https://x.example/hook', payload: {}, fetchImpl }),
    (error) =>
      error instanceof WebhookError && /timed out or was aborted/.test(error.message),
  );
});

test('buildIncomingMessagePayload includes attachments only when present', () => {
  const attachment = {
    type: 'image',
    image_key: 'img_1',
    path: '/tmp/media/om_msg_img_1.png',
    bytes: 68,
    ext: 'png',
  };
  const payload = buildIncomingMessagePayload({
    message: MESSAGE,
    senderOpenId: 'ou_user',
    text: 'hello\n[image: /tmp/media/om_msg_img_1.png]',
    receivedAt: '2026-01-01T00:00:00.000Z',
    attachments: [attachment],
  });

  assert.deepEqual(payload.attachments, [attachment]);
  assert.equal(payload.message_type, 'text');
});

test('orca-inbound formatter keeps downloaded attachments and image path text', () => {
  const formatted = formatWebhookPayload(
    {
      event_type: 'im.message.receive_v1',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      message_id: 'om_1',
      root_id: '',
      parent_id: '',
      sender_open_id: 'ou_user',
      message_type: 'image',
      text: '[image: /tmp/media/om_1_img_1.png]',
      received_at: '2026-01-01T00:00:00.000Z',
      attachments: [
        {
          type: 'image',
          image_key: 'img_1',
          path: '/tmp/media/om_1_img_1.png',
          bytes: 68,
          ext: 'png',
        },
      ],
    },
    'orca-inbound',
  );

  assert.equal(formatted.text, '[image: /tmp/media/om_1_img_1.png]');
  assert.equal(formatted.attachments.length, 1);
  assert.equal(formatted.attachments[0].path, '/tmp/media/om_1_img_1.png');
});
