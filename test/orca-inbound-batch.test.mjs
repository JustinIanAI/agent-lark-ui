import test from 'node:test';
import assert from 'node:assert/strict';

import { formatOrcaInboundPayload } from '../src/adapters/orca-inbound.mjs';

const FIRST = {
  event_type: 'im.message.receive_v1',
  chat_id: 'oc_1',
  chat_type: 'p2p',
  message_id: 'om_1',
  root_id: 'om_root',
  parent_id: '',
  sender_open_id: 'ou_user',
  message_type: 'text',
  text: 'hello',
  received_at: '2026-01-01T00:00:00.000Z',
};

test('S1-T4: formatOrcaInboundPayload carries messages[] verbatim on a batched payload', () => {
  const messages = [
    {
      message_id: 'om_1',
      chat_id: 'oc_1',
      sender_open_id: 'ou_user',
      message_type: 'text',
      text: 'hello',
      received_at: '2026-01-01T00:00:00.000Z',
      root_id: 'om_root',
      attachments: [],
      enrichment: 'done',
    },
    {
      message_id: 'om_2',
      chat_id: 'oc_1',
      sender_open_id: 'ou_user',
      message_type: 'text',
      text: 'world',
      received_at: '2026-01-01T00:00:01.000Z',
      root_id: 'om_root',
      attachments: [],
      enrichment: 'done',
    },
  ];
  const payload = {
    ...FIRST,
    attachments: [{ type: 'image', image_key: 'img_1', path: '/tmp/a.png' }],
    messages,
  };
  const formatted = formatOrcaInboundPayload(payload);
  assert.equal(formatted.chat_id, 'oc_1');
  assert.equal(formatted.chat_type, 'p2p');
  assert.equal(formatted.message_id, 'om_1');
  assert.equal(formatted.root_id, 'om_root');
  assert.equal(formatted.parent_id, '');
  assert.equal(formatted.sender_open_id, 'ou_user');
  assert.equal(formatted.message_type, 'text');
  assert.equal(formatted.text, 'hello');
  assert.equal(formatted.received_at, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(formatted.attachments, payload.attachments);
  assert.equal(formatted.messages, messages);
  assert.equal(formatted.messages.length, 2);
});

test('S1-T4: a non-batched payload keeps today exact output (no messages field)', () => {
  const formatted = formatOrcaInboundPayload(FIRST);
  assert.deepEqual(formatted, {
    chat_id: 'oc_1',
    chat_type: 'p2p',
    message_id: 'om_1',
    root_id: 'om_root',
    parent_id: '',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello',
    received_at: '2026-01-01T00:00:00.000Z',
  });
  assert.equal('messages' in formatted, false);
  assert.equal('attachments' in formatted, false);
  assert.equal('append_of' in formatted, false);
  assert.equal('context_hint' in formatted, false);
});

test('V11-T3: formatOrcaInboundPayload forwards append_of and context_hint when present', () => {
  const hint = {
    has_explicit_mention: false,
    thread_root_id: 'root_t',
    related_request_id: null,
    delivery_intent: 'steer',
  };
  const appendOf = {
    batch_id: 'batch_prev',
    message_ids: ['om_prev'],
    root_id: 'root_t',
  };
  const formatted = formatOrcaInboundPayload({
    ...FIRST,
    context_hint: hint,
    append_of: appendOf,
  });
  assert.deepEqual(formatted.context_hint, hint);
  assert.deepEqual(formatted.append_of, appendOf);
  assert.equal(formatted.chat_id, 'oc_1');
  assert.equal(formatted.text, 'hello');
  assert.equal('messages' in formatted, false);

  const normalized = formatOrcaInboundPayload({
    ...FIRST,
    context_hint: { thread_root_id: ' root_n ' },
    append_of: null,
  });
  assert.deepEqual(normalized.context_hint, {
    has_explicit_mention: false,
    thread_root_id: ' root_n ',
    related_request_id: null,
    delivery_intent: 'queue',
  });
  assert.equal(normalized.append_of, null);
});
