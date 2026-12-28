import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPackageVersion } from '../src/cli-meta.mjs';
import assert from 'node:assert/strict';

import {
  DEFAULT_WEBHOOK_MAX_RETRIES,
  MAX_WEBHOOK_MAX_RETRIES,
  WEBHOOK_FORMATS,
  WEBHOOK_RETRY_BASE_DELAY_MS,
  WebhookError,
  buildIncomingMessagePayload,
  formatWebhookPayload,
  forwardWebhook,
  resolveWebhookAdapter,
} from '../src/adapters/webhook.mjs';
import { buildCardActionText, formatOrcaInboundPayload, orcaInboundAdapter } from '../src/adapters/orca-inbound.mjs';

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
    /** @type {(error: any) => any} */ (
      (error) => error instanceof WebhookError && /Unknown webhook format/.test(error.message)
    ),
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
  assert.equal(calls[0].options.headers['user-agent'], `agent-lark-ui/${readPackageVersion()}`);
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
      sleep: async () => {},
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        assert.equal(error.status, 500);
        assert.match(error.message, /HTTP 500/);
        assert.match(error.message, /server exploded/);
        // Neither the full URL nor a token echoed alone may leak.
        assert.equal(error.message.includes('/hook/top-secret-token'), false);
        assert.equal(error.message.includes('top-secret-token'), false);
        return true;
      }
    ),
  );
});

test('forwardWebhook redacts the webhook URL from network errors', async () => {
  const url = 'https://agent.example.com/hook/secret-token';
  const fetchImpl = async () => {
    throw new Error(`connect ECONNREFUSED ${url}`);
  };

  await assert.rejects(
    forwardWebhook({ url, payload: {}, fetchImpl, sleep: async () => {} }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        assert.equal(error.message.includes('secret-token'), false);
        assert.match(error.message, /network error|ECONNREFUSED/);
        return true;
      }
    ),
  );
});

test('forwardWebhook maps TimeoutError to a clear message', async () => {
  const fetchImpl = async () => {
    const error = new Error('The operation was aborted');
    error.name = 'TimeoutError';
    throw error;
  };

  await assert.rejects(
    forwardWebhook({
      url: 'https://x.example/hook',
      payload: {},
      fetchImpl,
      sleep: async () => {},
    }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof WebhookError && /timed out or was aborted/.test(error.message)
    ),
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

function okResponse(status = 200) {
  return { ok: true, status, text: async () => '' };
}

function errorResponse(status, body = '') {
  return { ok: false, status, text: async () => body };
}

test('webhook retry defaults and bounds are exported', () => {
  assert.equal(DEFAULT_WEBHOOK_MAX_RETRIES, 2);
  assert.equal(MAX_WEBHOOK_MAX_RETRIES, 5);
  assert.equal(WEBHOOK_RETRY_BASE_DELAY_MS, 500);
});

test('forwardWebhook retries transient network errors and succeeds on attempt 2', async () => {
  let attempts = 0;
  const delays = [];
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('fetch failed');
    return okResponse(204);
  };

  const result = await forwardWebhook({
    url: 'https://agent.example.com/hook/secret-token',
    payload: CARD_ACTION,
    fetchImpl,
    sleep: async (ms) => delays.push(ms),
  });

  assert.deepEqual(result, { status: 204, body: '' });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [WEBHOOK_RETRY_BASE_DELAY_MS]);
});

test('forwardWebhook retries HTTP 503 and succeeds on retry', async () => {
  let attempts = 0;
  const delays = [];
  const fetchImpl = async () => {
    attempts += 1;
    return attempts === 1 ? errorResponse(503, 'temporarily unavailable') : okResponse(200);
  };

  const result = await forwardWebhook({
    url: 'https://agent.example.com/hook/token',
    payload: {},
    fetchImpl,
    sleep: async (ms) => delays.push(ms),
  });

  assert.equal(result.status, 200);
  assert.equal(attempts, 2);
  assert.equal(delays.length, 1);
});

test('forwardWebhook retries HTTP 429 and succeeds on retry', async () => {
  let attempts = 0;
  const delays = [];
  const fetchImpl = async () => {
    attempts += 1;
    return attempts === 1 ? errorResponse(429, 'rate limited') : okResponse(202);
  };

  const result = await forwardWebhook({
    url: 'https://agent.example.com/hook/token',
    payload: {},
    fetchImpl,
    sleep: async (ms) => delays.push(ms),
  });

  assert.equal(result.status, 202);
  assert.equal(attempts, 2);
  assert.equal(delays.length, 1);
});

test('forwardWebhook never retries HTTP 400, 401, 403 or 404', async () => {
  for (const status of [400, 401, 403, 404]) {
    let attempts = 0;
    const delays = [];
    await assert.rejects(
      forwardWebhook({
        url: 'https://agent.example.com/hook/token',
        payload: {},
        fetchImpl: async () => {
          attempts += 1;
          return errorResponse(status, `client error ${status}`);
        },
        sleep: async (ms) => delays.push(ms),
      }),
      /** @type {(error: any) => any} */ (
        (error) => {
          assert.ok(error instanceof WebhookError, `HTTP ${status}`);
          assert.equal(error.status, status, `HTTP ${status}`);
          assert.match(error.message, new RegExp(`HTTP ${status}`));
          return true;
        }
      ),
    );
    assert.equal(attempts, 1, `HTTP ${status}`);
    assert.deepEqual(delays, [], `HTTP ${status}`);
  }
});

test('forwardWebhook exhausts bounded retries and throws WebhookError', async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(
    forwardWebhook({
      url: 'https://agent.example.com/hook/token',
      payload: {},
      fetchImpl: async () => {
        attempts += 1;
        return errorResponse(503, 'still down');
      },
      sleep: async (ms) => delays.push(ms),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        assert.equal(error.status, 503);
        assert.match(error.message, /HTTP 503/);
        assert.match(error.message, /still down/);
        return true;
      }
    ),
  );
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [500, 1000]);
});

test('forwardWebhook with maxRetries=0 performs exactly one attempt', async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(
    forwardWebhook({
      url: 'https://agent.example.com/hook/token',
      payload: {},
      fetchImpl: async () => {
        attempts += 1;
        return errorResponse(503, 'down');
      },
      maxRetries: 0,
      sleep: async (ms) => delays.push(ms),
    }),
    /** @type {(error: any) => any} */ ((error) => error instanceof WebhookError && error.status === 503),
  );
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

test('forwardWebhook backoff is exponential and uses custom base delay', async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(
    forwardWebhook({
      url: 'https://agent.example.com/hook/token',
      payload: {},
      fetchImpl: async () => {
        attempts += 1;
        throw new Error('ECONNRESET');
      },
      maxRetries: 4,
      retryDelayMs: 25,
      sleep: async (ms) => delays.push(ms),
    }),
    /** @type {(error: any) => any} */ ((error) => error instanceof WebhookError && /ECONNRESET/.test(error.message)),
  );
  assert.equal(attempts, 5);
  assert.deepEqual(delays, [25, 50, 100, 200]);
});

test('forwardWebhook rejects invalid maxRetries fail-closed', async () => {
  for (const value of [-1, 6, 1.5, '2', NaN]) {
    let attempts = 0;
    await assert.rejects(
      forwardWebhook({
        url: 'https://agent.example.com/hook/token',
        payload: {},
        fetchImpl: async () => {
          attempts += 1;
          return okResponse(200);
        },
        maxRetries: /** @type {any} */ (value),
        sleep: async () => {},
      }),
      /** @type {(error: any) => any} */ ((error) => error instanceof WebhookError && /maxRetries/.test(error.message)),
      `maxRetries=${String(value)}`,
    );
    assert.equal(attempts, 0, `maxRetries=${String(value)}`);
  }
});

test('webhook retry logs never leak the webhook URL or token', async () => {
  const url = 'https://agent.example.com/hook/super-secret-webhook-token';
  const warns = [];
  const logger = {
    warn: (...args) => warns.push(args),
    info: () => {},
    error: () => {},
    debug: () => {},
  };
  let attempts = 0;
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      logger,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error(`connect ECONNRESET ${url}`);
        return errorResponse(503, `echo ${url} secret=app-secret-value`);
      },
      sleep: async () => {},
    }),
  );
  assert.equal(attempts, 3);
  assert.ok(warns.length >= 2);
  const serialized = JSON.stringify(warns);
  assert.equal(serialized.includes('super-secret-webhook-token'), false);
  assert.equal(serialized.includes(url), false);
  assert.equal(serialized.includes('app-secret-value'), false);
});

test('forwardWebhook scrubs short query tokens (<6 chars) from echoed bodies', async () => {
  const url = 'https://agent.example.com/hook?token=abc&sig=z9';
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => errorResponse(400, 'echo abc and z9'),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        assert.equal(error.message.includes('abc'), false);
        assert.equal(error.message.includes('z9'), false);
        assert.match(error.message, /\[redacted\]/);
        return true;
      }
    ),
  );
});

test('forwardWebhook scrubs raw and decoded percent-encoded query and path secrets', async () => {
  const url = 'https://agent.example.com/api/hooks/secret%20path?token=a%2Fb%3Dc';
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () =>
        errorResponse(400, 'raw=a%2Fb%3Dc decoded=a/b=c pathraw=secret%20path pathdecoded=secret path'),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        for (const leaked of ['a%2Fb%3Dc', 'a/b=c', 'secret%20path', 'secret path']) {
          assert.equal(error.message.includes(leaked), false, `leaked ${leaked}`);
        }
        return true;
      }
    ),
  );
});

test('forwardWebhook scrubs URL userinfo username and password', async () => {
  const url = 'https://user42:pass99@agent.example.com/hook/token';
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => errorResponse(400, 'echo user42 and pass99'),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        assert.equal(error.message.includes('user42'), false);
        assert.equal(error.message.includes('pass99'), false);
        return true;
      }
    ),
  );
});

test('forwardWebhook scrubs secrets before truncating the 300-char error snippet', async () => {
  const token = 'abcdefghijklmnop';
  const url = `https://agent.example.com/hook?token=${token}`;
  const body = `${'x'.repeat(295)}${token}tail`;
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => errorResponse(500, body),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        // Truncating first would leave the "abcde" prefix of the token.
        assert.equal(error.message.includes('abcde'), false);
        assert.equal(error.message.includes(token), false);
        return true;
      }
    ),
  );
});

test('forwardWebhook sends the same Idempotency-Key header on every retry attempt', async () => {
  const headerSnapshots = [];
  let attempts = 0;
  const fetchImpl = async (_url, options) => {
    attempts += 1;
    headerSnapshots.push({ ...options.headers });
    if (attempts < 3) return errorResponse(503, 'down');
    return okResponse(200);
  };

  const result = await forwardWebhook({
    url: 'https://agent.example.com/hook/token',
    payload: CARD_ACTION,
    idempotencyKey: 'im.message.receive_v1:om_1',
    fetchImpl,
    sleep: async () => {},
  });

  assert.equal(result.status, 200);
  assert.equal(headerSnapshots.length, 3);
  for (const headers of headerSnapshots) {
    assert.equal(headers['Idempotency-Key'], 'im.message.receive_v1:om_1');
  }
});

test('forwardWebhook scrubs equivalent percent-encoding hex-case and +/%20 variants', async () => {
  const url = 'https://agent.example.com/hook?token=a%2Fb%3Dc&q=hello%20world';
  const variants = [
    'a%2Fb%3Dc',
    'a%2fb%3dc',
    'a%2fb%3Dc',
    'a%2Fb%3dc',
    'a/b=c',
    'hello%20world',
    'hello+world',
    'hello world',
  ];
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => errorResponse(400, `echo ${variants.join(' | ')}`),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        for (const leaked of variants) {
          assert.equal(error.message.includes(leaked), false, `leaked ${leaked}: ${error.message}`);
        }
        return true;
      }
    ),
  );
});

test('forwardWebhook scrubs encoded forms of an originally decoded token and + as space', async () => {
  const url = 'https://agent.example.com/hook?token=a/b=c&q=hello+world';
  const variants = ['a%2Fb%3Dc', 'a%2fb%3dc', 'a/b=c', 'hello+world', 'hello%20world', 'hello%2Bworld', 'hello world'];
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => errorResponse(500, `echo ${variants.join(' | ')}`),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        for (const leaked of variants) {
          assert.equal(error.message.includes(leaked), false, `leaked ${leaked}: ${error.message}`);
        }
        return true;
      }
    ),
  );
});

test('forwardWebhook scrubs mixed-case percent encodings beyond 6 escapes without combinatorial caps', async () => {
  const rawToken = 'a%2Fb%3Dc%2Fe%3Df%2Fg%3Dh%2Fi%3Dj';
  const url = `https://agent.example.com/hook?token=${rawToken}`;
  const variants = [
    rawToken,
    'a%2fb%3dc%2fe%3df%2fg%3dh%2fi%3dj',
    'a%2Fb%3Dc%2Fe%3Df%2Fg%3Dh%2Fi%3Dj',
    // Mixed across all 8 escapes: neither all-lower nor all-upper.
    'a%2fb%3dc%2Fe%3Df%2fg%3Dh%2Fi%3dj',
    'a%2Fb%3dc%2Fe%3df%2Fg%3Dh%2Fi%3dj',
    'a/b=c/e=f/g=h/i=j',
  ];
  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => errorResponse(400, `echo ${variants.join(' | ')}`),
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        for (const leaked of variants) {
          assert.equal(error.message.includes(leaked), false, `leaked ${leaked}: ${error.message}`);
        }
        return true;
      }
    ),
  );
});

test('WebhookError never exposes the raw fetch error via cause or nested fields', async () => {
  const url = 'https://user42:pass99@agent.example.com/hook/token?token=a%2Fb%3Dc&q=hello%20world';
  const rawError = new Error(`connect failed for ${url} token=a%2fb%3dc q=hello+world`);
  rawError.name = 'TypeError';
  /** @type {any} */ (rawError).code = 'ECONNRESET';
  rawError.cause = new Error(`inner failure ${url} user42 pass99`);
  /** @type {any} */ (rawError).url = url;

  await assert.rejects(
    forwardWebhook({
      url,
      payload: {},
      maxRetries: 0,
      fetchImpl: async () => {
        throw rawError;
      },
    }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof WebhookError);
        assert.equal(error.status, undefined);
        const serialized = JSON.stringify({
          message: error.message,
          name: error.name,
          stack: error.stack,
          cause: error.cause,
        });
        for (const leaked of [
          url,
          'user42',
          'pass99',
          'a%2Fb%3Dc',
          'a%2fb%3dc',
          'a/b=c',
          'hello%20world',
          'hello+world',
          'inner failure',
        ]) {
          assert.equal(serialized.includes(leaked), false, `leaked ${leaked} in ${serialized}`);
        }
        if (error.cause !== undefined) {
          assert.equal(error.cause instanceof Error, true);
          const cause = /** @type {any} */ (error.cause);
          const causeSerialized = JSON.stringify({
            message: cause.message,
            name: cause.name,
            code: cause.code,
            stack: cause.stack,
          });
          for (const leaked of ['user42', 'pass99', 'a%2Fb%3Dc', url]) {
            assert.equal(causeSerialized.includes(leaked), false, leaked);
          }
        }
        return true;
      }
    ),
  );
});

test('forwardWebhook omits Idempotency-Key when no key is provided', async () => {
  const headersSeen = [];
  await forwardWebhook({
    url: 'https://agent.example.com/hook/token',
    payload: {},
    fetchImpl: async (_url, options) => {
      headersSeen.push(options.headers);
      return okResponse(200);
    },
  });
  assert.equal(headersSeen.length, 1);
  assert.equal('Idempotency-Key' in headersSeen[0], false);
});

test('S1-T8: forwardWebhook reads User-Agent version dynamically from packageRoot', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-webhook-pkg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgFile = path.join(dir, 'package.json');
  fs.writeFileSync(pkgFile, JSON.stringify({ version: '9.8.7' }));
  const agents = [];
  const fetchImpl = async (_url, options) => {
    agents.push(options.headers['user-agent']);
    return { ok: true, status: 202, text: async () => '' };
  };
  await forwardWebhook({
    url: 'https://agent.example.com/hook/abc',
    payload: { event_type: 'im.message.receive_v1' },
    maxRetries: 0,
    packageRoot: dir,
    fetchImpl,
  });
  assert.deepEqual(agents, ['agent-lark-ui/9.8.7']);
  fs.writeFileSync(pkgFile, JSON.stringify({ version: '10.11.12' }));
  await forwardWebhook({
    url: 'https://agent.example.com/hook/abc',
    payload: { event_type: 'im.message.receive_v1' },
    maxRetries: 0,
    packageRoot: dir,
    fetchImpl,
  });
  assert.deepEqual(agents, ['agent-lark-ui/9.8.7', 'agent-lark-ui/10.11.12']);

  const source = fs.readFileSync(
    path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/adapters/webhook.mjs'),
    'utf8',
  );
  assert.equal(/agent-lark-ui\/\d+\.\d+\.\d+/.test(source), false);
  assert.match(source, /readPackageVersion\(\{ packageRoot \}\)/);
});
