import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createMcpServer, runMcpStdio } from '../src/mcp-server.mjs';

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-mcp-conc-'));
  const storePath = path.join(dir, 'hitl-requests.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register({
    protocol: 'agent_hitl_v1',
    request_id: 'req_pending_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Pending request',
    summary: 'Waiting for user',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });
  return { dir, storePath };
}

function collectStdout() {
  const lines = [];
  let buf = '';
  const stream = {
    write(chunk) {
      buf += String(chunk);
      let idx = buf.indexOf('\n');
      while (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) lines.push(JSON.parse(line));
        idx = buf.indexOf('\n');
      }
      return true;
    },
  };
  return { lines, stream };
}

test('runMcpStdio dispatches concurrently so wait_for_decision does not block ping or status', async () => {
  const { dir, storePath } = makeTempStore();
  try {
    const stdin = new PassThrough();
    const { lines, stream: stdout } = collectStdout();
    const done = runMcpStdio({
      stdin,
      stdout,
      storePath,
      env: {},
    });

    // Long wait_for_decision that would block a sequential loop for 10s
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'wait_for_decision',
          arguments: {
            request_id: 'req_pending_1',
            timeout_ms: 10_000,
            poll_interval_ms: 25,
          },
        },
      })}\n`,
    );

    // Concurrent ping + status must reply immediately before wait finishes
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_decision_status',
          arguments: { request_id: 'req_pending_1' },
        },
      })}\n`,
    );

    // Wait briefly for ping and status
    const start = Date.now();
    while (lines.length < 2 && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(
      lines.map((l) => l.id).sort((a, b) => a - b),
      [2, 3],
    );

    // Now cancel request 1 via notifications/cancelled (should suppress its response)
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1, reason: 'client abort' },
      })}\n`,
    );
    stdin.end();

    const exitCode = await done;
    assert.equal(exitCode, 0);
    assert.ok(Date.now() - start < 2000, 'cancellation must unblock immediately');
    assert.equal(
      lines.some((l) => l.id === 1),
      false,
      'cancelled request must not emit a response',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('notifications/cancelled distinguishes numeric and string request IDs and ignores unknown IDs', async () => {
  const { dir, storePath } = makeTempStore();
  try {
    const server = createMcpServer({ storePath, env: {} });

    const waitNum = server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'wait_for_decision',
        arguments: {
          request_id: 'req_pending_1',
          timeout_ms: 500,
          poll_interval_ms: 20,
        },
      },
    });
    const waitStr = server.handleMessage({
      jsonrpc: '2.0',
      id: '1',
      method: 'tools/call',
      params: {
        name: 'wait_for_decision',
        arguments: {
          request_id: 'req_pending_1',
          timeout_ms: 150,
          poll_interval_ms: 20,
        },
      },
    });

    // Unknown and invalid cancel notifications return null cleanly
    assert.equal(
      await server.handleMessage({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 999 },
      }),
      null,
    );
    assert.equal(
      await server.handleMessage({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: 'bad',
      }),
      null,
    );

    // Cancel numeric id 1 only — string id "1" must finish with timeout response
    await new Promise((r) => setTimeout(r, 15));
    const cancelRes = await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    });
    assert.equal(cancelRes, null);

    const [numRes, strRes] = await Promise.all([waitNum, waitStr]);
    assert.equal(numRes, null);
    assert.equal(strRes.id, '1');
    assert.equal(strRes.result.structuredContent.timed_out, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
