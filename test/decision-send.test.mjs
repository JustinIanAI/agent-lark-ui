import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { main, sendDecisionRequest } from '../src/decision-send.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-send-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRequest(dir, overrides = {}) {
  const request = {
    request_id: 'req_cli_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'CLI send test',
    summary: 'Send this decision card.',
    ...overrides,
  };
  const file = path.join(dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(request), 'utf8');
  return { file, request };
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

test('dry-run prints the Card 2.0 JSON without loading credentials or calling Feishu', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const io = captureIo();
  const code = await main(
    ['--request', file, '--dry-run', '--json'],
    { env: {}, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 0);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, true);
  assert.equal(result.request_id, 'req_cli_1');
  assert.equal(result.card_schema, '2.0');
  assert.equal(result.card.schema, '2.0');
  assert.equal(result.card.header.template, 'orange');
});

test('send creates an interactive Card 2.0 message and registers the request', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const storeFile = path.join(dir, 'store.json');
  const calls = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.push(args);
          return { code: 0, data: { message_id: 'om_sent_1' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_test_chat',
      '--store',
      storeFile,
      '--json',
    ],
    {
      env: {
        FEISHU_APP_ID: 'cli_test',
        FEISHU_APP_SECRET: 'secret_test',
      },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => new Date('2026-12-15T14:00:00.000Z'),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.deepEqual(result, {
    ok: true,
    request_id: 'req_cli_1',
    message_id: 'om_sent_1',
    card_schema: '2.0',
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { receive_id_type: 'chat_id' });
  assert.equal(calls[0].data.receive_id, 'oc_test_chat');
  assert.equal(calls[0].data.msg_type, 'interactive');
  const content = JSON.parse(calls[0].data.content);
  assert.equal(content.schema, '2.0');
  assert.equal(content.header.template, 'orange');
  assert.equal(content.header.title.content, '[待决策 · router] CLI send test');

  const store = new HitlRequestStore({ filePath: storeFile });
  const record = store.get('req_cli_1');
  assert.equal(record.message_id, 'om_sent_1');
  assert.equal(record.chat_id, 'oc_test_chat');
  assert.equal(record.status, 'pending');
});

test('an invalid DecisionRequest exits 2 without calling Feishu', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir, { kind: 'vote' });
  const io = captureIo();
  const code = await main(
    ['--request', file, '--chat-id', 'oc_test_chat', '--json'],
    { env: {}, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 2);
  assert.match(io.err, /kind|INVALID/i);
});

test('Feishu API rejection exits 1 and does not register the request', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const storeFile = path.join(dir, 'store.json');
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_test_chat',
      '--store',
      storeFile,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client: {
        im: {
          message: {
            create: async () => ({ code: 99991663, msg: 'invalid receive_id' }),
          },
        },
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 1);
  assert.match(io.err, /99991663/);
  assert.equal(new HitlRequestStore({ filePath: storeFile }).get('req_cli_1'), null);
});

// ---------------------------------------------------------------------------
// S2-T4 / S2-T5 — execution receipts: service layer + CLI
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';
import {
  DECISION_SEND_USAGE,
  UsageError,
  getDecisionStatus,
  parseDecisionSendArgs,
  updateDecisionExecution,
} from '../src/decision-send.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';

const RECEIPT_NOW = '2026-12-17T12:00:00.000Z';
const REVISION_RE = /^r-[0-9a-f]{64}\.r\d{6}\.json$/;

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function seedReceiptStore(t, { id = 'req_exec_1', status = 'resolved', exec = null } = {}) {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date(RECEIPT_NOW),
  });
  const request = normalizeDecisionRequest({
    request_id: id,
    source_bot: 'router',
    kind: 'approval',
    title: 'Execution receipt test',
    summary: 'Verify the execution receipt flow.',
  });
  store.register(request, { message_id: `om_${id}`, chat_id: 'oc_chat_exec' });
  if (status === 'resolved') {
    store.resolve(id, {
      choice_id: 'approve',
      choice_label: '批准',
      operator_id: 'ou_owner',
      resolved_at: RECEIPT_NOW,
      event_id: 'evt_seed',
    });
  } else if (status === 'applied' || status === 'failed') {
    store.resolve(id, {
      choice_id: 'approve',
      choice_label: '批准',
      operator_id: 'ou_owner',
      resolved_at: RECEIPT_NOW,
      event_id: 'evt_seed',
    });
    const marked = store.recordExecution(id, {
      outcome: status,
      summary: 'seed receipt',
      execution_id: exec?.execution_id ?? null,
      reported_by: 'seed-bot',
      now: RECEIPT_NOW,
    });
    assert.equal(marked.ok, true);
    if (exec?.card_patched_at || exec?.card_patch_error) {
      const patch = store.recordExecutionPatch(id, {
        ok: Boolean(exec.card_patched_at),
        error: exec.card_patch_error ?? null,
        now: RECEIPT_NOW,
      });
      assert.equal(patch.ok, true);
    }
  }
  return { dir, storePath, id, request };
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

function makePatchClient({ failWith = null, calls = [] } = {}) {
  return {
    calls,
    im: {
      message: {
        patch: async (args) => {
          calls.push(args);
          if (failWith) throw failWith;
          return { code: 0 };
        },
      },
    },
  };
}

test('S2-T5.1 CLI parser accepts new receipt flags and enforces mutual exclusion', () => {
  for (const flag of [
    '--apply',
    '--fail',
    '--status',
    '--summary',
    '--execution-id',
    '--reported-by',
  ]) {
    assert.ok(DECISION_SEND_USAGE.includes(flag), flag);
  }
  const apply = parseDecisionSendArgs([
    '--apply',
    'req_1',
    '--summary',
    'done',
    '--execution-id',
    'exec-1',
    '--reported-by',
    'bot',
    '--store',
    '/tmp/store.json',
  ]);
  assert.equal(apply.apply, 'req_1');
  assert.equal(apply.summary, 'done');
  assert.equal(apply.executionId, 'exec-1');
  assert.equal(apply.reportedBy, 'bot');
  const fail = parseDecisionSendArgs(['--fail', 'req_1', '--json']);
  assert.equal(fail.fail, 'req_1');
  const status = parseDecisionSendArgs(['--status', 'req_1']);
  assert.equal(status.status, 'req_1');

  const invalidArgv = [
    ['--apply', 'req_1', '--fail', 'req_1'],
    ['--apply', 'req_1', '--status', 'req_1'],
    ['--apply', 'req_1', '--invalidate', 'req_1'],
    ['--apply', 'req_1', '--cancel', 'req_1'],
    ['--fail', 'req_1', '--invalidate', 'req_1'],
    ['--status', 'req_1', '--cancel', 'req_1'],
    ['--apply', 'req_1', '--request', 'request.json'],
    ['--apply', 'req_1', '--template', 'pr-review'],
    ['--apply', 'req_1', '--chat-id', 'oc_chat_1'],
    ['--fail', 'req_1', '--request', 'request.json'],
    ['--status', 'req_1', '--request', 'request.json'],
    ['--status', 'req_1', '--chat-id', 'oc_chat_1'],
    ['--status', 'req_1', '--summary', 'x'],
    ['--invalidate', 'req_1', '--summary', 'x'],
    ['--cancel', 'req_1', '--execution-id', 'exec-1'],
    ['--apply', 'req_1', '--reported-by', 'bot', '--request', 'x'],
    ['--apply', 'req_1', '--reason', 'nope'],
    ['--fail', 'req_9', '--summary', 'x', '--template', 'pr-review'],
  ];
  for (const argv of invalidArgv) {
    assert.throws(
      () => parseDecisionSendArgs(argv),
      (error) => error instanceof UsageError,
      argv.join(' '),
    );
  }
  assert.throws(
    () => parseDecisionSendArgs(['--apply', 'req_1', '--execution-id', 'bad id!']),
    (error) => error instanceof UsageError,
  );
});

test('S2-T5.1 CLI validates receipt fields (exit 2) and scrubs before length checks', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const before = snapshotTree(dir);
  const invalidCases = [
    ['--apply', id, '--summary', '   ', '--dry-run', '--json'],
    ['--apply', id, '--summary', 's'.repeat(501), '--dry-run', '--json'],
    ['--apply', id, '--summary', 'line1\nline2', '--dry-run', '--json'],
    ['--apply', id, '--reported-by', 'r'.repeat(129), '--dry-run', '--json'],
    ['--apply', id, '--reported-by', '   ', '--dry-run', '--json'],
    ['--apply', id, '--execution-id', 'bad id!', '--dry-run', '--json'],
    ['--apply', id, '--summary', 'ok\u0001bad', '--dry-run', '--json'],
  ];
  for (const args of invalidCases) {
    const io = captureIo();
    const code = await main(args, {
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    });
    assert.equal(code, 2, `${args.join(' ')} -> ${io.out}${io.err}`);
  }
  assert.deepEqual(snapshotTree(dir), before);

  // Scrub-before-validate: a long configured secret shrinks under 500.
  const secret = 'S'.repeat(50);
  const longRaw = `${'a'.repeat(450)}${secret}${'b'.repeat(20)}`;
  assert.ok(longRaw.length > 500);
  const shrinkIo = captureIo();
  const shrinkCode = await main(
    [
      '--apply',
      id,
      '--summary',
      longRaw,
      '--reported-by',
      `bot ${secret}`,
      '--store',
      storePath,
      '--dry-run',
      '--json',
    ],
    {
      env: { LARK_APP_SECRET: secret, LARK_APP_ID: 'cli_test' },
      stdout: shrinkIo.stdout,
      stderr: shrinkIo.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(shrinkCode, 0, shrinkIo.err);
  assert.equal(JSON.stringify(shrinkIo.out).includes(secret), false);
  const preview = JSON.parse(shrinkIo.out);
  assert.equal(preview.ok, true);
  assert.equal(preview.dry_run, true);
  assert.match(preview.execution.summary, /\[REDACTED\]/);
  assert.ok(preview.execution.summary.length <= 500);
  assert.match(JSON.stringify(preview.card), /REDACTED/);
  assert.equal(JSON.stringify(preview).includes(secret), false);
  assert.deepEqual(snapshotTree(dir), before);

  // Short secret expansion (`[REDACTED]`) pushes a raw <=500 value over 500.
  const expandIo = captureIo();
  const expandCode = await main(
    [
      '--apply',
      id,
      '--summary',
      `${'x'.repeat(496)}zz`,
      '--store',
      storePath,
      '--dry-run',
      '--json',
    ],
    {
      env: { LARK_APP_SECRET: 'zz' },
      stdout: expandIo.stdout,
      stderr: expandIo.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(expandCode, 2);
  assert.deepEqual(snapshotTree(dir), before);
});

test('S2-T4.1 updateDecisionExecution transitions, patches card once and records metadata', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const client = makePatchClient();
  const result = await updateDecisionExecution({
    client,
    storePath,
    requestId: id,
    action: 'apply',
    summary: '已发布 v1',
    executionId: 'exec-1',
    reportedBy: 'deploy-bot',
    now: () => RECEIPT_NOW,
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'apply');
  assert.equal(result.request_id, id);
  assert.equal(result.status, 'applied');
  assert.equal(result.message_id, `om_${id}`);
  assert.equal(result.patched, true);
  assert.equal(result.execution.outcome, 'applied');
  assert.equal(result.execution.summary, '已发布 v1');
  assert.equal(result.execution.execution_id, 'exec-1');
  assert.equal(result.execution.reported_by, 'deploy-bot');
  assert.equal(result.execution.reported_at, RECEIPT_NOW);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].path.message_id, `om_${id}`);
  const card = JSON.parse(client.calls[0].data.content);
  assert.equal(card.header.title.content, '[已执行 · router] Execution receipt test');
  assert.equal(card.header.template, 'green');
  assert.match(JSON.stringify(card.body), /✅ 已执行/);
  assert.match(JSON.stringify(card.body), /已发布 v1/);
  const record = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(record.status, 'applied');
  assert.equal(record.execution.card_patched_at, RECEIPT_NOW);
  assert.equal(record.execution.card_patch_error, null);

  // Idempotent replay with matching execution_id: no patch, no write.
  const before = snapshotTree(dir);
  const repeat = await updateDecisionExecution({
    client,
    storePath,
    requestId: id,
    action: 'apply',
    summary: 'already there',
    executionId: 'exec-1',
    now: () => RECEIPT_NOW,
  });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.idempotent, true);
  assert.equal(repeat.already, true);
  assert.equal(repeat.patched, false);
  assert.equal(client.calls.length, 1);
  assert.deepEqual(snapshotTree(dir), before);

  // Failed transition on a separate id.
  const second = seedReceiptStore(t, { id: 'req_exec_2' });
  const failed = await updateDecisionExecution({
    client,
    storePath: second.storePath,
    requestId: second.id,
    action: 'fail',
    summary: '部署失败',
    now: () => RECEIPT_NOW,
  });
  assert.equal(failed.ok, true);
  assert.equal(failed.action, 'fail');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.patched, true);
  assert.equal(client.calls.length, 2);
  const failCard = JSON.parse(client.calls[1].data.content);
  assert.equal(failCard.header.title.content, '[执行失败 · router] Execution receipt test');
  assert.equal(failCard.header.template, 'red');
  assert.match(JSON.stringify(failCard.body), /⚠️ 执行失败/);
  assert.match(JSON.stringify(failCard.body), /原因：部署失败/);
});

test('S2-T4.1 updateDecisionExecution dry-run previews without store writes or patch', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const before = snapshotTree(dir);
  const client = makePatchClient();
  const preview = await updateDecisionExecution({
    client,
    storePath,
    requestId: id,
    action: 'apply',
    summary: 'dry run summary',
    executionId: 'exec-dry',
    reportedBy: 'bot',
    dryRun: true,
    now: () => RECEIPT_NOW,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.action, 'apply');
  assert.equal(preview.request_id, id);
  assert.equal(preview.status, 'applied');
  assert.equal(preview.message_id, `om_${id}`);
  assert.equal(preview.card.schema, '2.0');
  assert.equal(preview.card.header.title.content, '[已执行 · router] Execution receipt test');
  assert.equal(preview.execution.outcome, 'applied');
  assert.equal(preview.execution.summary, 'dry run summary');
  assert.equal(preview.execution.execution_id, 'exec-dry');
  assert.equal(preview.execution.reported_by, 'bot');
  assert.equal(client.calls.length, 0);
  assert.deepEqual(snapshotTree(dir), before);
});

test('S2-T4.1 patch failure is non-fatal, scrubbed, and retry repatches', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const failing = makePatchClient({
    failWith: new Error('patch failed secret SVC_SECRET_123\n    at stack (/tmp/x.mjs:1:1)'),
  });
  const first = await updateDecisionExecution({
    client: failing,
    storePath,
    requestId: id,
    action: 'apply',
    summary: 'done SVC_SECRET_123',
    executionId: 'exec-retry',
    secrets: ['SVC_SECRET_123'],
    now: () => RECEIPT_NOW,
  });
  assert.equal(first.ok, true);
  assert.equal(first.status, 'applied');
  assert.equal(first.patched, false);
  assert.match(first.patch_error, /\[REDACTED\]/);
  assert.equal(first.patch_error.includes('SVC_SECRET_123'), false);
  assert.equal(first.patch_error.includes('\n'), false);
  assert.equal(first.patch_error.includes('at stack'), false);
  assert.equal(first.execution.summary, 'done [REDACTED]');
  const record = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(record.status, 'applied');
  assert.equal(record.execution.card_patched_at, null);
  assert.match(record.execution.card_patch_error, /\[REDACTED\]/);
  assert.equal(record.execution.card_patch_error.includes('SVC_SECRET_123'), false);
  assert.equal(record.execution.card_patch_error.includes('\n'), false);
  assert.equal(JSON.stringify(first).includes('SVC_SECRET_123'), false);

  // Idempotent retry with the same execution_id repairs the unpatched card.
  const working = makePatchClient();
  const retry = await updateDecisionExecution({
    client: working,
    storePath,
    requestId: id,
    action: 'apply',
    executionId: 'exec-retry',
    now: () => RECEIPT_NOW,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.idempotent, true);
  assert.equal(retry.already, true);
  assert.equal(retry.patched, true);
  assert.equal(working.calls.length, 1);
  const repaired = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(repaired.execution.card_patched_at, RECEIPT_NOW);
  assert.equal(repaired.execution.card_patch_error, null);
});

test('S2-T4.1 service layer scrubs secrets before validating length/controls', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const before = snapshotTree(dir);
  const secret = 'SVC_SECRET_123';
  await assert.rejects(
    () =>
      updateDecisionExecution({
        storePath,
        requestId: id,
        action: 'apply',
        summary: `${'a'.repeat(496)}${'zz'}`,
        secrets: ['zz'],
        now: () => RECEIPT_NOW,
      }),
    (error) => error instanceof UsageError,
  );
  await assert.rejects(
    () =>
      updateDecisionExecution({
        storePath,
        requestId: id,
        action: 'apply',
        summary: 'bad\nnewline',
        secrets: [secret],
        now: () => RECEIPT_NOW,
      }),
    (error) => error instanceof UsageError,
  );
  await assert.rejects(
    () =>
      updateDecisionExecution({
        storePath,
        requestId: id,
        action: 'apply',
        reportedBy: 'r'.repeat(129),
        secrets: [secret],
        now: () => RECEIPT_NOW,
      }),
    (error) => error instanceof UsageError,
  );
  await assert.rejects(
    () =>
      updateDecisionExecution({
        storePath,
        requestId: id,
        action: 'apply',
        executionId: 'bad id',
        secrets: [secret],
        now: () => RECEIPT_NOW,
      }),
    (error) => error instanceof UsageError,
  );
  assert.deepEqual(snapshotTree(dir), before);

  const longRaw = `${'a'.repeat(450)}${'S'.repeat(50)}${'b'.repeat(20)}`;
  const client = makePatchClient();
  const accepted = await updateDecisionExecution({
    client,
    storePath,
    requestId: id,
    action: 'apply',
    summary: longRaw,
    reportedBy: `bot ${'S'.repeat(50)}`,
    secrets: ['S'.repeat(50), secret],
    now: () => RECEIPT_NOW,
  });
  assert.equal(accepted.ok, true);
  assert.equal(JSON.stringify(accepted).includes('S'.repeat(50)), false);
  assert.match(accepted.execution.summary, /\[REDACTED\]/);
  assert.match(accepted.execution.reported_by, /\[REDACTED\]/);
  const cardContent = client.calls[0].data.content;
  assert.equal(cardContent.includes('S'.repeat(50)), false);
  assert.match(cardContent, /REDACTED/);
  const stored = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(JSON.stringify(stored).includes('S'.repeat(50)), false);
});

test('S2-T5.1 CLI --apply/--fail live JSON, patch, idempotent and conflict/exit codes', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  let patchCalls = 0;
  const patchCallsLog = [];
  const client = {
    im: {
      message: {
        patch: async (args) => {
          patchCalls += 1;
          patchCallsLog.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const baseIo = () => captureIo();
  let io = baseIo();
  let code = await main(
    [
      '--apply',
      id,
      '--summary',
      '发布完成',
      '--execution-id',
      'exec-cli-1',
      '--reported-by',
      'cli-bot',
      '--store',
      storePath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 0, io.err);
  const applied = JSON.parse(io.out);
  assert.equal(applied.ok, true);
  assert.equal(applied.action, 'apply');
  assert.equal(applied.request_id, id);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.message_id, `om_${id}`);
  assert.equal(applied.patched, true);
  assert.equal(applied.execution.summary, '发布完成');
  assert.equal(applied.execution.execution_id, 'exec-cli-1');
  assert.equal(applied.execution.reported_by, 'cli-bot');
  assert.equal(patchCalls, 1);
  const patchedCard = JSON.parse(patchCallsLog[0].data.content);
  assert.equal(patchedCard.header.template, 'green');
  assert.match(JSON.stringify(patchedCard.body), /✅ 已执行/);
  assert.equal(new HitlRequestStore({ filePath: storePath }).get(id).status, 'applied');

  // Idempotent retry: exit 0, no extra patch.
  io = baseIo();
  code = await main(
    [
      '--apply',
      id,
      '--execution-id',
      'exec-cli-1',
      '--store',
      storePath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 0, io.err);
  const repeated = JSON.parse(io.out);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.already, true);
  assert.equal(patchCalls, 1);

  // execution_conflict -> EXECUTION_CONFLICT exit 1, no store mutation.
  const beforeConflict = snapshotTree(dir);
  io = baseIo();
  code = await main(
    [
      '--apply',
      id,
      '--execution-id',
      'exec-cli-2',
      '--store',
      storePath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 1);
  const conflict = JSON.parse(io.out);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'EXECUTION_CONFLICT');
  assert.equal(conflict.action, 'apply');
  assert.equal(conflict.request_id, id);
  assert.equal(conflict.status, 'applied');
  assert.equal(typeof conflict.message, 'string');
  assert.deepEqual(snapshotTree(dir), beforeConflict);

  // Opposite outcome -> ALREADY_APPLIED exit 1.
  io = baseIo();
  code = await main(
    ['--fail', id, '--store', storePath, '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 1);
  const opposite = JSON.parse(io.out);
  assert.equal(opposite.ok, false);
  assert.equal(opposite.code, 'ALREADY_APPLIED');
  assert.equal(opposite.status, 'applied');

  // pending / not resolved -> NOT_RESOLVED exit 1.
  const pendingDir = tmpDir(t);
  const pendingStorePath = path.join(pendingDir, 'store.json');
  const pendingStore = new HitlRequestStore({ filePath: pendingStorePath });
  pendingStore.register(
    normalizeDecisionRequest({
      request_id: 'req_pending',
      source_bot: 'router',
      kind: 'approval',
      title: 'Pending',
      summary: 'Pending test',
    }),
    { message_id: 'om_pending', chat_id: 'oc_chat_exec' },
  );
  io = baseIo();
  code = await main(
    ['--apply', 'req_pending', '--store', pendingStorePath, '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 1);
  const notResolved = JSON.parse(io.out);
  assert.equal(notResolved.ok, false);
  assert.equal(notResolved.code, 'NOT_RESOLVED');
  assert.equal(notResolved.request_id, 'req_pending');

  // missing -> NOT_FOUND exit 1.
  io = baseIo();
  code = await main(
    ['--fail', 'req_missing', '--store', storePath, '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 1);
  const notFound = JSON.parse(io.out);
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, 'NOT_FOUND');
  assert.equal(notFound.request_id, 'req_missing');
});

test('S2-T5.1 CLI --fail live renders failed receipt and scrubs patch error', async (t) => {
  const { storePath, id } = seedReceiptStore(t);
  const failingClient = {
    im: {
      message: {
        patch: async () => {
          throw new Error('patch failed secret_test\n  at line');
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--fail',
      id,
      '--summary',
      '发布失败',
      '--execution-id',
      'exec-fail-1',
      '--store',
      storePath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client: failingClient,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'fail');
  assert.equal(result.status, 'failed');
  assert.equal(result.patched, false);
  assert.match(result.patch_error, /\[REDACTED\]/);
  assert.equal(result.patch_error.includes('secret_test'), false);
  assert.equal(result.patch_error.includes('\n'), false);
  assert.equal(storePath.includes('secret_test'), false);
  const record = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(record.status, 'failed');
  assert.equal(record.execution.card_patched_at, null);
  assert.match(record.execution.card_patch_error, /\[REDACTED\]/);
  assert.equal(record.execution.card_patch_error.includes('secret_test'), false);
});

test('S2-T5.1 CLI --dry-run previews receipt card with zero store mutation and no credentials', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const before = snapshotTree(dir);
  const patchCalls = [];
  const client = {
    im: {
      message: {
        patch: async (args) => {
          patchCalls.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--apply',
      id,
      '--summary',
      'preview only',
      '--store',
      storePath,
      '--dry-run',
      '--json',
    ],
    { env: {}, client, stdout: io.stdout, stderr: io.stderr, now: () => RECEIPT_NOW },
  );
  assert.equal(code, 0, io.err);
  const preview = JSON.parse(io.out);
  assert.equal(preview.ok, true);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.action, 'apply');
  assert.equal(preview.request_id, id);
  assert.equal(preview.status, 'applied');
  assert.equal(preview.card.schema, '2.0');
  assert.equal(preview.card.header.template, 'green');
  assert.match(JSON.stringify(preview.card.body), /✅ 已执行/);
  assert.equal(preview.execution.outcome, 'applied');
  assert.equal(preview.execution.summary, 'preview only');
  assert.equal(patchCalls.length, 0);
  assert.deepEqual(snapshotTree(dir), before);
});

test('S2-T4/T5 getDecisionStatus and CLI --status are pure-read zero-write and credential-free', async (t) => {
  // v2 applied store
  const { dir, storePath, id } = seedReceiptStore(t, { status: 'applied' });
  const before = snapshotTree(dir);
  const projection = getDecisionStatus({ storePath, requestId: id, now: () => RECEIPT_NOW });
  assert.equal(projection.ok, true);
  assert.equal(projection.found, true);
  assert.equal(projection.request_id, id);
  assert.equal(projection.status, 'applied');
  assert.equal(projection.decision_resolved, true);
  assert.equal(projection.execution.outcome, 'applied');
  assert.equal(projection.message_id, `om_${id}`);
  assert.equal(projection.chat_id, 'oc_chat_exec');
  assert.deepEqual(snapshotTree(dir), before);

  // CLI --status must not access env or load credentials/SDK.
  const trapEnv = new Proxy(
    {},
    {
      get() {
        throw new Error('status must not read env');
      },
      has() {
        throw new Error('status must not read env');
      },
    },
  );
  let sdkCalled = false;
  const io = captureIo();
  const code = await main(
    ['--status', id, '--store', storePath, '--json'],
    {
      env: trapEnv,
      get sdk() {
        sdkCalled = true;
        throw new Error('status must not load sdk');
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 0, io.err);
  assert.equal(sdkCalled, false);
  const status = JSON.parse(io.out);
  assert.equal(status.ok, true);
  assert.equal(status.found, true);
  assert.equal(status.request_id, id);
  assert.equal(status.status, 'applied');
  assert.equal(status.decision_resolved, true);
  assert.equal(status.execution.outcome, 'applied');
  assert.equal(status.message_id, `om_${id}`);
  assert.equal(status.chat_id, 'oc_chat_exec');
  assert.equal(status.created_at, RECEIPT_NOW);
  assert.equal(status.expires_at, null);
  assert.equal(status.updated_at, RECEIPT_NOW);
  assert.deepEqual(snapshotTree(dir), before);

  // legacy-only store: zero disk writes, no .d created, legacy bytes unchanged.
  const legacyDir = tmpDir(t);
  const legacyFile = path.join(legacyDir, 'requests.json');
  const legacyRaw = `${JSON.stringify({
    version: 1,
    updated_at: RECEIPT_NOW,
    requests: {
      req_legacy_status: {
        request_id: 'req_legacy_status',
        status: 'resolved',
        request: normalizeDecisionRequest({
          request_id: 'req_legacy_status',
          source_bot: 'router',
          kind: 'approval',
          title: 'Legacy',
          summary: 'Legacy summary',
        }),
        message_id: 'om_legacy',
        chat_id: 'oc_legacy',
        created_at: RECEIPT_NOW,
        expires_at: null,
        processing: null,
        last_error: null,
        resolution: { choice_id: 'approve' },
        updated_at: RECEIPT_NOW,
      },
    },
  }, null, 2)}\n`;
  fs.writeFileSync(legacyFile, legacyRaw, 'utf8');
  const legacyStat = fs.statSync(legacyFile);
  const legacyDirBefore = fs.readdirSync(legacyDir).sort();
  const legacyIo = captureIo();
  const legacyCode = await main(
    ['--status', 'req_legacy_status', '--store', legacyFile, '--json'],
    {
      env: trapEnv,
      stdout: legacyIo.stdout,
      stderr: legacyIo.stderr,
    },
  );
  assert.equal(legacyCode, 0, legacyIo.err);
  const legacyStatus = JSON.parse(legacyIo.out);
  assert.equal(legacyStatus.ok, true);
  assert.equal(legacyStatus.found, true);
  assert.equal(legacyStatus.status, 'resolved');
  assert.equal(legacyStatus.decision_resolved, true);
  assert.equal(legacyStatus.execution, null);
  assert.equal(fs.existsSync(`${legacyFile}.d`), false);
  assert.deepEqual(fs.readdirSync(legacyDir).sort(), legacyDirBefore);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyRaw);
  assert.equal(fs.statSync(legacyFile).ino, legacyStat.ino);
  assert.equal(fs.statSync(legacyFile).mtimeMs, legacyStat.mtimeMs);

  // empty store: NOT_FOUND exit 1, no .d dir created.
  const emptyDir = tmpDir(t);
  const emptyFile = path.join(emptyDir, 'requests.json');
  const emptyIo = captureIo();
  const emptyCode = await main(
    ['--status', 'req_none', '--store', emptyFile, '--json'],
    { env: trapEnv, stdout: emptyIo.stdout, stderr: emptyIo.stderr },
  );
  assert.equal(emptyCode, 1);
  const notFound = JSON.parse(emptyIo.out);
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, 'NOT_FOUND');
  assert.equal(notFound.found, false);
  assert.equal(notFound.request_id, 'req_none');
  assert.equal(typeof notFound.message, 'string');
  assert.equal(fs.existsSync(`${emptyFile}.d`), false);
  assert.deepEqual(fs.readdirSync(emptyDir), []);

  // compacted tombstone reported not found with zero writes.
  const compactDir = tmpDir(t);
  const compactFile = path.join(compactDir, 'requests.json');
  const compactId = 'req_compacted';
  const compactStoreDir = `${compactFile}.d`;
  fs.mkdirSync(compactStoreDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(
      compactStoreDir,
      `r-${sha256(compactId)}.r000001.json`,
    ),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: `w-${randomUUID()}`,
      record: {
        request_id: compactId,
        status: 'compacted',
        compacted_at: RECEIPT_NOW,
      },
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  const compactBefore = snapshotTree(compactDir);
  const compactIo = captureIo();
  const compactCode = await main(
    ['--status', compactId, '--store', compactFile, '--json'],
    { env: trapEnv, stdout: compactIo.stdout, stderr: compactIo.stderr },
  );
  assert.equal(compactCode, 1);
  const compactResult = JSON.parse(compactIo.out);
  assert.equal(compactResult.ok, false);
  assert.equal(compactResult.code, 'NOT_FOUND');
  assert.equal(compactResult.found, false);
  assert.deepEqual(snapshotTree(compactDir), compactBefore);
});

test('R1-F2 all C0/C1 controls are normalized in patch_error and persisted metadata', async (t) => {
  const { storePath, id } = seedReceiptStore(t);
  const controlClient = makePatchClient({
    failWith: new Error('first\u0001second\u0002tail\u007f\u009fend'),
  });
  const result = await updateDecisionExecution({
    client: controlClient,
    storePath,
    requestId: id,
    action: 'apply',
    summary: 'done',
    executionId: 'exec-r1-f2',
    now: () => RECEIPT_NOW,
  });
  assert.equal(result.ok, true);
  assert.equal(result.patched, false);
  assert.match(result.patch_error, /first/);
  assert.match(result.patch_error, /second/);
  assert.match(result.patch_error, /tail/);
  assert.match(result.patch_error, /end/);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(result.patch_error), false);
  assert.equal(JSON.stringify(result).includes('\\u0001'), false);
  const stored = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(stored.status, 'applied');
  assert.equal(stored.execution.card_patched_at, null);
  assert.equal(stored.execution.card_patch_error, result.patch_error);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(stored.execution.card_patch_error), false);

  // CLI path: returned JSON and persisted metadata match with no controls.
  const cliSeed = seedReceiptStore(t, { id: 'req_r1_f2_cli' });
  const io = captureIo();
  const code = await main(
    ['--fail', cliSeed.id, '--store', cliSeed.storePath, '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client: makePatchClient({
        failWith: new Error('alpha\u0001beta\u0002gamma\u0003delta\u0007omega'),
      }),
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 0, io.err);
  const cliResult = JSON.parse(io.out);
  assert.equal(cliResult.ok, true);
  assert.equal(cliResult.patched, false);
  assert.match(cliResult.patch_error, /alpha/);
  assert.match(cliResult.patch_error, /omega/);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(cliResult.patch_error), false);
  const cliStored = new HitlRequestStore({ filePath: cliSeed.storePath }).get(cliSeed.id);
  assert.equal(cliStored.execution.card_patched_at, null);
  assert.equal(cliStored.execution.card_patch_error, cliResult.patch_error);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(cliStored.execution.card_patch_error), false);
});

test('R1-F3 equivalent percent-encoded secret variants are scrubbed in service, CLI and storage', async (t) => {
  const { dir, storePath, id } = seedReceiptStore(t);
  const secret = 'abc/def?x=1 y';
  const variants = [
    'abc%2fdef%3fx%3d1%20y',
    'abc%2Fdef%3Fx%3D1%20y',
    'abc%2fdef%3Fx%3D1+y',
    'abc%2Fdef%3Fx%3D1+y',
    '%61bc%2fdef%3fx%3d1%20y',
  ];
  const client = makePatchClient();
  const result = await updateDecisionExecution({
    client,
    storePath,
    requestId: id,
    action: 'apply',
    summary: `leak ${variants.join(' | ')} end`,
    reportedBy: `bot ${variants[0]}`,
    secrets: [secret],
    now: () => RECEIPT_NOW,
  });
  assert.equal(result.ok, true);
  assert.match(result.execution.summary, /\[REDACTED\]/);
  assert.match(result.execution.reported_by, /\[REDACTED\]/);
  assert.equal(JSON.stringify(result).toLowerCase().includes('abc%2fdef'), false);
  for (const variant of variants) {
    assert.equal(result.execution.summary.toLowerCase().includes(variant.toLowerCase()), false);
  }
  const cardContent = client.calls[0].data.content;
  assert.equal(cardContent.toLowerCase().includes('abc%2fdef'), false);
  assert.match(cardContent, /REDACTED/);
  const stored = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(JSON.stringify(stored).toLowerCase().includes('abc%2fdef'), false);
  assert.match(stored.execution.summary, /\[REDACTED\]/);
  const rawStore = snapshotTree(dir).map((entry) => entry.content).join('\n').toLowerCase();
  assert.equal(rawStore.includes('abc%2fdef'), false);
  assert.equal(rawStore.includes('abc%2Fdef'.toLowerCase()), false);

  // Encoded secret shrinks under the 500 limit before length validation.
  const shrinkSeed = seedReceiptStore(t, { id: 'req_r1_f3_shrink' });
  const longSecret = 'abc/def?x=1&y=2&z=3&w=4&q=5';
  const encodedLong = encodeURIComponent(longSecret);
  const rawLong = `${'x'.repeat(470)}${encodedLong}`;
  assert.ok(rawLong.length > 500);
  const shrunk = await updateDecisionExecution({
    client: makePatchClient(),
    storePath: shrinkSeed.storePath,
    requestId: shrinkSeed.id,
    action: 'apply',
    summary: rawLong,
    secrets: [longSecret],
    now: () => RECEIPT_NOW,
  });
  assert.equal(shrunk.ok, true);
  assert.ok(shrunk.execution.summary.length <= 500);
  assert.equal(shrunk.execution.summary.toLowerCase().includes(encodedLong.toLowerCase()), false);
  assert.match(shrunk.execution.summary, /\[REDACTED\]/);

  // CLI live path with encoded variant in summary.
  const cliSeed = seedReceiptStore(t, { id: 'req_r1_f3_cli' });
  const cliClient = makePatchClient();
  const io = captureIo();
  const code = await main(
    [
      '--apply',
      cliSeed.id,
      '--summary',
      'leak abc%2fdef and %61bc%2Fdef',
      '--reported-by',
      'bot abc%2Fdef',
      '--store',
      cliSeed.storePath,
      '--json',
    ],
    {
      env: { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'abc/def' },
      client: cliClient,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 0, io.err);
  assert.equal(io.out.toLowerCase().includes('abc%2fdef'), false);
  assert.equal(io.out.includes('abc/def'), false);
  assert.match(io.out, /\[REDACTED\]/);
  assert.equal(cliClient.calls[0].data.content.toLowerCase().includes('abc%2fdef'), false);
  const cliStored = new HitlRequestStore({ filePath: cliSeed.storePath }).get(cliSeed.id);
  assert.equal(JSON.stringify(cliStored).toLowerCase().includes('abc%2fdef'), false);
  assert.equal(cliStored.execution.summary.includes('abc/def'), false);
  assert.match(cliStored.execution.summary, /\[REDACTED\]/);
});

test('R1-F4 CLI client initialization failure persists scrubbed card_patch_error metadata', async (t) => {
  const { storePath, id } = seedReceiptStore(t);
  const io = captureIo();
  const code = await main(
    ['--apply', id, '--store', storePath, '--json'],
    {
      env: { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'init_secret_123' },
      get sdk() {
        throw new Error('sdk init failed init_secret_123\n    at stack (/tmp/init.mjs:1:1)');
      },
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => RECEIPT_NOW,
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'applied');
  assert.equal(result.patched, false);
  assert.equal(typeof result.patch_error, 'string');
  assert.match(result.patch_error, /Feishu client unavailable/);
  assert.match(result.patch_error, /\[REDACTED\]/);
  assert.equal(result.patch_error.includes('init_secret_123'), false);
  assert.equal(result.patch_error.includes('\n'), false);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(result.patch_error), false);
  const record = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(record.status, 'applied');
  assert.equal(record.execution.card_patched_at, null);
  assert.equal(record.execution.card_patch_error, result.patch_error);
  assert.equal(record.execution.card_patch_error.includes('init_secret_123'), false);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(record.execution.card_patch_error), false);

  // Empty environment (config error path) also persists the patch failure.
  const second = seedReceiptStore(t, { id: 'req_r1_f4_empty_env' });
  const io2 = captureIo();
  const code2 = await main(
    ['--fail', second.id, '--store', second.storePath, '--json'],
    { env: {}, stdout: io2.stdout, stderr: io2.stderr, now: () => RECEIPT_NOW },
  );
  assert.equal(code2, 0, io2.err);
  const result2 = JSON.parse(io2.out);
  assert.equal(result2.ok, true);
  assert.equal(result2.status, 'failed');
  assert.equal(result2.patched, false);
  assert.match(result2.patch_error, /Feishu client unavailable/);
  const record2 = new HitlRequestStore({ filePath: second.storePath }).get(second.id);
  assert.equal(record2.execution.card_patched_at, null);
  assert.equal(record2.execution.card_patch_error, result2.patch_error);
});

// ---------------------------------------------------------------------------
// S2-T4 / S2-T5 (Slice 2): feed-dedup warnings[] + orthogonal allowed_approvers
// ---------------------------------------------------------------------------

function sendMockClient() {
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_s2_new' } };
        },
      },
    },
  };
  return { client, created };
}

test('S2-T4: sendDecisionRequest surfaces FEED_SUPPRESSED warning and skips the send', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const suppressed = [];
  const feedDedup = {
    decide: (input) => {
      suppressed.push(input);
      return {
        action: 'suppress',
        reason: 'cooldown_active',
        suppressed_count: 3,
        next_allowed_at: '2026-12-18T00:00:30.000Z',
      };
    },
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Feed guard test',
      summary: 'Suppressed by cooldown.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
    feedChatId: 'oc_chat_s2',
    feedDedupKey: 'agent:1:event',
  });
  assert.equal(result.ok, true, 'suppressed decision is non-blocking');
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_SUPPRESSED',
      reason: 'cooldown_active',
      suppressed_count: 3,
      next_allowed_at: '2026-12-18T00:00:30.000Z',
    },
  ]);
  assert.equal(created.length, 0, 'no Feishu send when suppressed');
  assert.equal(suppressed.length, 1, 'decide called once');
  assert.equal(suppressed[0].chatId, 'oc_chat_s2');
  assert.equal(suppressed[0].dedupKey, 'agent:1:event');
  assert.equal(suppressed[0].priority, 'normal');
});

test('S2-T4: sendDecisionRequest surfaces FEED_COALESCED warning and skips the send', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const feedDedup = {
    decide: () => ({
      action: 'coalesce',
      reason: 'burst_cap_exceeded',
      suppressed_count: 5,
      next_allowed_at: '2026-12-18T00:05:00.000Z',
    }),
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'Feed guard coalesce',
      summary: 'Coalesced into digest.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
  });
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_COALESCED',
      reason: 'burst_cap_exceeded',
      suppressed_count: 5,
      next_allowed_at: '2026-12-18T00:05:00.000Z',
    },
  ]);
  assert.equal(created.length, 0, 'no Feishu send when coalesced');
});

test('S2-T4: sendDecisionRequest priority bypass sends with no warning', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const feedDedup = {
    decide: () => ({
      action: 'send',
      reason: 'priority_bypass',
      suppressed_count: 0,
      next_allowed_at: null,
    }),
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_3',
      source_bot: 'router',
      kind: 'approval',
      title: 'Priority bypass',
      summary: 'Always sends.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
  });
  assert.equal(result.ok, true);
  assert.equal(result.warnings, undefined, 'priority bypass never warns');
  assert.equal(created.length, 1, 'the card was still sent');
});

test('S2-T4: sendDecisionRequest without feedDedup is unchanged (backward compatible)', async (t) => {
  const dir = tmpDir(t);
  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_4',
      source_bot: 'router',
      kind: 'approval',
      title: 'No guard',
      summary: 'Plain send.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
  });
  assert.deepEqual(result, {
    ok: true,
    request_id: 'req_s2_feed_4',
    message_id: 'om_s2_new',
    card_schema: '2.0',
  });
});

test('S2-T4: suppressed send emits exactly one feed_suppressed audit event', async (t) => {
  const dir = tmpDir(t);
  const { client } = sendMockClient();
  const recorded = [];
  const feedDedup = {
    decide: () => ({
      action: 'suppress',
      reason: 'cooldown_active',
      suppressed_count: 1,
      next_allowed_at: '2026-12-18T00:00:30.000Z',
    }),
  };
  await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_5',
      source_bot: 'router',
      kind: 'approval',
      title: 'Audit feed',
      summary: 'Suppressed.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
    auditStore: { record: (event) => recorded.push(event) },
  });
  assert.equal(recorded.length, 1, 'exactly one feed_suppressed audit event');
  assert.equal(recorded[0].event, 'feed_suppressed');
  assert.equal(recorded[0].request_id, 'req_s2_feed_5');
  assert.equal(recorded[0].outcome, 'suppress');
  assert.deepEqual(recorded[0].data, {
    reason: 'cooldown_active',
    suppressed_count: 1,
    next_allowed_at: '2026-12-18T00:00:30.000Z',
  });
});

test('S2-T5: sendDecisionRequest attaches allowedApprovers orthogonally and persists it', async (t) => {
  const dir = tmpDir(t);
  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_orth_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Orthogonal attach',
      summary: 'Allowlist attached post-compilation.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    allowedApprovers: [' ou_aaaa11 ', 'ou_bbbb22', 'ou_aaaa11'],
  });
  assert.equal(result.ok, true);
  const store = new HitlRequestStore({ filePath: path.join(dir, 'store.json') });
  const record = store.get('req_s2_orth_1');
  assert.deepEqual(record.request.allowed_approvers, ['ou_aaaa11', 'ou_bbbb22']);
  const cardJson = JSON.stringify(result.card ?? {});
  assert.ok(!cardJson.includes('ou_aaaa11'), 'raw open_id never in card JSON');
});

test('S2-T5: sendDecisionRequest rejects invalid allowedApprovers fail-closed', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_orth_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'Bad allowlist',
      summary: 'Rejected.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    allowedApprovers: ['not_an_open_id'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_ALLOWED_APPROVERS');
  assert.equal(created.length, 0, 'no Feishu call on validation failure');
  assert.equal(
    fs.existsSync(path.join(dir, 'store.json')),
    false,
    'zero store writes on validation failure',
  );
});

test('S2-T5: CLI --allowed-approvers attaches the allowlist on the send path', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const storeFile = path.join(dir, 'store.json');
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_cli_approvers' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_cli_chat',
      '--store',
      storeFile,
      '--allowed-approvers',
      'ou_aaaa11, ou_bbbb22',
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => new Date('2026-12-18T00:00:00.000Z'),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  const store = new HitlRequestStore({ filePath: storeFile });
  assert.deepEqual(store.get('req_cli_1').request.allowed_approvers, [
    'ou_aaaa11',
    'ou_bbbb22',
  ]);
});

test('S2-T5: CLI --allowed-approvers with an invalid open_id exits 2 before any send', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_should_not_send' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_cli_chat',
      '--allowed-approvers',
      'ou_short,ou_aaaa11',
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 2, 'invalid allowlist exits 2');
  assert.equal(created.length, 0, 'no Feishu call');
  assert.match(io.err, /open_id/);
});

test('S2-T5: supersede semantics — omitted field reverts to open-chat, no inheritance', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-18T00:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_s2_sup_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Restricted revision 1',
      summary: 'Only ou_owner11 may act.',
      subject_id: 'pr:acme/service#9',
      subject_revision: 'rev1',
      allowed_approvers: ['ou_owner11'],
    }),
    { message_id: 'om_sup_1', chat_id: 'oc_sup_chat' },
  );

  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: normalizeDecisionRequest({
      request_id: 'req_s2_sup_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'Open revision 2',
      summary: 'Allowlist omitted — open chat.',
      subject_id: 'pr:acme/service#9',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_sup_chat',
    storePath,
    now,
  });
  assert.equal(result.ok, true);
  const reopened = new HitlRequestStore({ filePath: storePath });
  assert.equal(reopened.get('req_s2_sup_1').status, 'invalidated');
  const fresh = reopened.get('req_s2_sup_2');
  assert.equal(fresh.status, 'pending');
  assert.equal('allowed_approvers' in fresh.request, false, 'omitted field is not inherited');
});

test('S2-T5: supersede semantics — explicit change widens the allowlist', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-18T00:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_s2_sup_3',
      source_bot: 'router',
      kind: 'approval',
      title: 'Restricted revision 1',
      summary: 'Only ou_owner11 may act.',
      subject_id: 'pr:acme/service#10',
      subject_revision: 'rev1',
      allowed_approvers: ['ou_owner11'],
    }),
    { message_id: 'om_sup_3', chat_id: 'oc_sup_chat' },
  );

  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: normalizeDecisionRequest({
      request_id: 'req_s2_sup_4',
      source_bot: 'router',
      kind: 'approval',
      title: 'Widened revision 2',
      summary: 'Two approvers now.',
      subject_id: 'pr:acme/service#10',
      subject_revision: 'rev2',
      allowed_approvers: ['ou_owner11', 'ou_partner2'],
    }),
    chatId: 'oc_sup_chat',
    storePath,
    now,
    allowedApprovers: ['ou_owner11', 'ou_partner2'],
  });
  assert.equal(result.ok, true);
  const reopened = new HitlRequestStore({ filePath: storePath });
  const fresh = reopened.get('req_s2_sup_4');
  assert.deepEqual(fresh.request.allowed_approvers, ['ou_owner11', 'ou_partner2']);
  assert.equal(reopened.get('req_s2_sup_3').status, 'invalidated');
});
