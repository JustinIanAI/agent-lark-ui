import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { main } from '../src/decision-send-cli.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

const NOW = '2026-12-17T12:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-receipt-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => (out += chunk) },
    stderr: { write: (chunk) => (err += chunk) },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function snapshotTree(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else {
        out.push({
          rel: path.relative(dir, full),
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          content: fs.readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(dir);
  return out;
}

function cardActionEvent({ requestId, messageId, eventId }) {
  return {
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'card.action.trigger',
      create_time: '1765809000000',
    },
    event: {
      operator: { open_id: 'ou_owner' },
      token: 'card-callback-token',
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'router',
          choice_id: 'approve',
        },
      },
      context: {
        open_message_id: messageId,
        open_chat_id: 'oc_e2e_chat',
      },
    },
  };
}

test('S2-T8.5 end-to-end temp store: send -> click -> webhook 2xx -> resolved -> --apply/--fail -> receipt card + pure-read --status', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const created = [];
  const patches = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: `om_e2e_${created.length}` } };
        },
        patch: async (args) => {
          patches.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const env = { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' };

  const sendRequest = async (requestId) => {
    const file = path.join(dir, `${requestId}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        request_id: requestId,
        source_bot: 'router',
        kind: 'approval',
        title: `E2E ${requestId}`,
        summary: 'Verify end-to-end receipt flow.',
      }),
      'utf8',
    );
    const sendIo = captureIo();
    const code = await main(
      [
        '--request',
        file,
        '--chat-id',
        'oc_e2e_chat',
        '--store',
        storePath,
        '--json',
      ],
      {
        env,
        client,
        stdout: sendIo.stdout,
        stderr: sendIo.stderr,
        now: () => NOW,
      },
    );
    assert.equal(code, 0, sendIo.err);
    const sent = JSON.parse(sendIo.out);
    assert.equal(sent.ok, true);
    return sent.message_id;
  };

  const applyMessageId = await sendRequest('req_e2e_apply');
  const failMessageId = await sendRequest('req_e2e_fail');

  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date(NOW),
  });
  assert.equal(store.get('req_e2e_apply').status, 'pending');
  assert.equal(store.get('req_e2e_fail').status, 'pending');

  const callbackPatches = [];
  let webhookCalls = 0;
  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_owner'] },
    dedupe: {
      checkAndAddMany(keys) {
        return keys.filter(Boolean).every((key) => typeof key === 'string');
      },
    },
    hitlStore: store,
    forwardToWebhook: async () => {
      webhookCalls += 1;
      return { ok: true };
    },
    patchCard: async ({ messageId, card }) => {
      callbackPatches.push({ messageId, card });
    },
    now: () => NOW,
  });

  const ack = await handler(
    cardActionEvent({
      requestId: 'req_e2e_apply',
      messageId: applyMessageId,
      eventId: 'evt_e2e_apply_1',
    }),
  );
  assert.equal(ack.card.type, 'raw');
  await handler.waitForIdle();
  assert.equal(store.get('req_e2e_apply').status, 'resolved');
  assert.equal(store.get('req_e2e_apply').resolution.choice_id, 'approve');
  assert.equal(webhookCalls, 1);

  const failAck = await handler(
    cardActionEvent({
      requestId: 'req_e2e_fail',
      messageId: failMessageId,
      eventId: 'evt_e2e_fail_1',
    }),
  );
  assert.equal(failAck.card.type, 'raw');
  await handler.waitForIdle();
  assert.equal(store.get('req_e2e_fail').status, 'resolved');
  assert.equal(webhookCalls, 2);
  assert.equal(callbackPatches.length, 2);

  // Pure-read --status before receipt transitions: zero disk writes.
  const beforeStatus = snapshotTree(dir);
  const statusIoBefore = captureIo();
  const statusCodeBefore = await main(
    ['--status', 'req_e2e_apply', '--store', storePath, '--json'],
    {
      stdout: statusIoBefore.stdout,
      stderr: statusIoBefore.stderr,
      now: () => NOW,
    },
  );
  assert.equal(statusCodeBefore, 0, statusIoBefore.err);
  const statusBefore = JSON.parse(statusIoBefore.out);
  assert.equal(statusBefore.ok, true);
  assert.equal(statusBefore.status, 'resolved');
  assert.equal(statusBefore.decision_resolved, true);
  assert.equal(statusBefore.execution, null);
  assert.deepEqual(snapshotTree(dir), beforeStatus);

  // CLI --apply records applied and patches the receipt card.
  const applyIo = captureIo();
  const applyCode = await main(
    [
      '--apply',
      'req_e2e_apply',
      '--summary',
      'deployed by e2e',
      '--execution-id',
      'e2e-exec-1',
      '--reported-by',
      'e2e-bot',
      '--store',
      storePath,
      '--json',
    ],
    {
      env,
      client,
      stdout: applyIo.stdout,
      stderr: applyIo.stderr,
      now: () => NOW,
    },
  );
  assert.equal(applyCode, 0, applyIo.err);
  const applied = JSON.parse(applyIo.out);
  assert.equal(applied.ok, true);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.patched, true);
  assert.equal(applied.execution.outcome, 'applied');
  assert.equal(applied.execution.execution_id, 'e2e-exec-1');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].path.message_id, applyMessageId);
  assert.match(patches[0].data.content, /已执行/);
  assert.doesNotMatch(patches[0].data.content, /"tag":"button"/);

  // CLI --fail records failed and patches the failure receipt card.
  const failIo = captureIo();
  const failCode = await main(
    [
      '--fail',
      'req_e2e_fail',
      '--summary',
      'deploy failed by e2e',
      '--reported-by',
      'e2e-bot',
      '--store',
      storePath,
      '--json',
    ],
    {
      env,
      client,
      stdout: failIo.stdout,
      stderr: failIo.stderr,
      now: () => NOW,
    },
  );
  assert.equal(failCode, 0, failIo.err);
  const failed = JSON.parse(failIo.out);
  assert.equal(failed.ok, true);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.patched, true);
  assert.equal(failed.execution.outcome, 'failed');
  assert.equal(patches.length, 2);
  assert.equal(patches[1].path.message_id, failMessageId);
  assert.match(patches[1].data.content, /执行失败/);

  // Pure-read --status after receipts: zero disk writes and correct projection.
  const beforeAfterStatus = snapshotTree(dir);
  const statusIoAfter = captureIo();
  const statusCodeAfter = await main(
    ['--status', 'req_e2e_fail', '--store', storePath, '--json'],
    {
      stdout: statusIoAfter.stdout,
      stderr: statusIoAfter.stderr,
      now: () => NOW,
    },
  );
  assert.equal(statusCodeAfter, 0, statusIoAfter.err);
  const statusAfter = JSON.parse(statusIoAfter.out);
  assert.equal(statusAfter.ok, true);
  assert.equal(statusAfter.status, 'failed');
  assert.equal(statusAfter.decision_resolved, true);
  assert.equal(statusAfter.execution.outcome, 'failed');
  assert.equal(statusAfter.execution.execution_id, null);
  assert.deepEqual(snapshotTree(dir), beforeAfterStatus);

  // No lock/reclaim/claim artifacts and immutable revision files only.
  const names = snapshotTree(dir).map((entry) => entry.rel);
  for (const forbidden of ['.lock', '.reclaim', '.claim']) {
    assert.equal(
      names.some((name) => name.includes(forbidden)),
      false,
      `unexpected ${forbidden} artifact`,
    );
  }
  assert.ok(names.some((name) => name.includes('.d/') && name.endsWith('.json')));
  const finalRecords = new HitlRequestStore({ filePath: storePath }).list();
  assert.equal(finalRecords.find((record) => record.request_id === 'req_e2e_apply').status, 'applied');
  assert.equal(finalRecords.find((record) => record.request_id === 'req_e2e_fail').status, 'failed');
});
