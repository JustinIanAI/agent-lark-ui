import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  compilePrReviewInput,
  detectLowSignalSummary,
  validateTemplateInput,
  getPrReviewSchema,
} from '../src/index.mjs';
import { compilePrReviewInputAsync } from '../src/templates/pr-review.mjs';
import { main as sendMain } from '../src/decision-send-cli.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

function baseInput(overrides = {}) {
  return {
    request_id: 'req_summary_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 11,
      title: 'Improve card details',
      url: 'https://github.com/acme/service/pull/11',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：已补充结构化实施计划与模块亮点并通过测试。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-w35-summary-'));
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

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return response.result?.structuredContent ?? JSON.parse(response.result.content[0].text);
}

test('REQ-W35-006: detector covers reason classes, ordering and safeguards', () => {
  assert.deepEqual(detectLowSignalSummary(null), []);
  assert.deepEqual(detectLowSignalSummary(undefined), []);
  assert.deepEqual(detectLowSignalSummary('x'), []);

  assert.deepEqual(detectLowSignalSummary({ verdict_summary: '', pr: 'x' }), []);
  const all = detectLowSignalSummary({
    evidence_markdown: '+12 -3',
    diff_summary: 'https://example.com/pr/1',
    change_highlights: [{ module: 'src', summary: '' }],
    plan_summary: 'TBD',
  });
  assert.deepEqual(
    all.map((w) => [w.field, w.reason]),
    [
      ['plan_summary', 'trivial_text'],
      ['change_highlights', 'trivial_text'],
      ['diff_summary', 'bare_url_only'],
      ['evidence_markdown', 'diff_stats_only'],
    ],
  );
  for (const warning of all) {
    assert.equal(warning.code, 'LOW_SIGNAL_SUMMARY');
    assert.equal(typeof warning.message, 'string');
    assert.equal(typeof warning.suggestion, 'string');
  }

  assert.equal(detectLowSignalSummary({ plan_summary: '' })[0].reason, 'empty');
  assert.equal(detectLowSignalSummary({ plan_summary: '—' })[0].reason, 'empty');
  for (const stat of [
    '+12 -3',
    '+12/-3',
    '3 files changed, 10 insertions(+), 2 deletions(-)',
    '2 files changed, 5 insertions, 1 deletion',
    '10 lines changed',
    '10 insertions(+)',
    '2 deletions',
  ]) {
    const warnings = detectLowSignalSummary({ diff_summary: stat });
    assert.equal(warnings[0]?.reason, 'diff_stats_only', stat);
  }
  assert.equal(detectLowSignalSummary({ diff_summary: '修复了登录崩溃问题并补充测试' }).length, 0);
  assert.equal(detectLowSignalSummary({ diff_summary: '见 https://example.com/pr/1 已修复竞态' }).length, 0);
  assert.equal(detectLowSignalSummary({ diff_summary: '新增 3 个模块并修复登录崩溃' }).length, 0);
  assert.equal(detectLowSignalSummary({ plan_summary: 'https://example.com/pr/1' })[0].reason, 'bare_url_only');
  assert.equal(detectLowSignalSummary({ plan_summary: 'tbd' })[0].reason, 'trivial_text');
  assert.equal(detectLowSignalSummary({ plan_summary: '已修复登录崩溃并补充完整回归测试' }).length, 0);
  // Markdown/code/headings count as visible content.
  assert.equal(detectLowSignalSummary({ plan_summary: '## 计划\n\n```js\nrunTests()\n```' }).length, 0);
  // files metadata is never scored.
  assert.equal(
    detectLowSignalSummary({
      change_highlights: [{ module: 'src/auth', summary: '修复令牌过期后的刷新竞态', files: ['+999 -888', 'a.js'] }],
    }).length,
    0,
  );
  assert.equal(detectLowSignalSummary({ plan_summary: '\u0000\u0001' }).length, 1);
  assert.doesNotThrow(() => detectLowSignalSummary({ change_highlights: [null, 42] }));
});

test('REQ-W35-006 regression: diff-stat classifier is linear-time and preserves token semantics', () => {
  const repeatedLine = '1 file changed, 5 insertions(+), 3 deletions(-)\n';
  const prose = '修复登录崩溃并补充完整回归测试';
  const withProse = repeatedLine.repeat(14) + prose;
  assert.ok(Buffer.byteLength(withProse, 'utf8') >= 600);
  const proseStart = performance.now();
  const proseWarnings = detectLowSignalSummary({ diff_summary: withProse });
  const proseElapsed = performance.now() - proseStart;
  assert.equal(
    proseWarnings.some((w) => w.reason === 'diff_stats_only'),
    false,
  );
  assert.ok(proseElapsed < 50, `repeated stats + prose took ${proseElapsed.toFixed(2)}ms`);

  const statsOnly = repeatedLine.repeat(14).trim();
  const statsStart = performance.now();
  const statsWarnings = detectLowSignalSummary({ diff_summary: statsOnly });
  const statsElapsed = performance.now() - statsStart;
  assert.equal(statsWarnings[0]?.reason, 'diff_stats_only');
  assert.ok(statsElapsed < 50, `repeated stats took ${statsElapsed.toFixed(2)}ms`);

  // Adjacent tokens may split a signed digit run (`+12` + `1 file changed`).
  assert.equal(detectLowSignalSummary({ diff_summary: '+121 file changed' })[0]?.reason, 'diff_stats_only');
  assert.equal(
    detectLowSignalSummary({ diff_summary: '+1 file changed' }).some((w) => w.reason === 'diff_stats_only'),
    false,
  );
});

test('REQ-W35-005/008: structured plan and highlights compile in order without breaking legacy', () => {
  const compiled = compilePrReviewInput(
    baseInput({
      plan_summary: '第一步：补充校验。\r\n第二步：添加回归测试。',
      change_highlights: [
        { module: '  src/auth ', summary: '修复\n令牌刷新竞态', files: ['src/auth.mjs', 'test/auth.test.mjs'] },
        { module: 'docs', summary: '更新协议说明' },
      ],
      diff_summary: '修改认证与文档。',
      evidence_markdown: '完整证据正文。',
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors ?? compiled));
  const collapsibles = compiled.blocks.filter((b) => b.type === 'collapsible');
  assert.equal(collapsibles.length, 1);
  const md = collapsibles[0].markdown;
  const planIdx = md.indexOf('### 实施计划');
  const highlightIdx = md.indexOf('### 模块变更亮点');
  const diffIdx = md.indexOf('### Diff 摘要');
  const evidenceIdx = md.indexOf('### 完整证据');
  assert.ok(planIdx >= 0 && planIdx < highlightIdx && highlightIdx < diffIdx && diffIdx < evidenceIdx);
  assert.match(md, /- \*\*src\/auth\*\*：修复 令牌刷新竞态（文件：src\/auth\.mjs, test\/auth\.test\.mjs）/);
  assert.match(md, /- \*\*docs\*\*：更新协议说明/);

  const blankPlan = compilePrReviewInput(baseInput({ plan_summary: '   \n  ' }));
  assert.equal(blankPlan.ok, true);
  assert.equal(
    blankPlan.blocks.some((b) => b.type === 'collapsible'),
    false,
  );

  const minimal = compilePrReviewInput(baseInput());
  assert.equal(minimal.ok, true);
  assert.deepEqual(minimal.warnings ?? [], []);
  assert.equal(
    minimal.blocks.some((b) => b.type === 'collapsible'),
    false,
  );

  for (const bad of [
    { plan_summary: 42 },
    { plan_summary: 'x'.repeat(4001) },
    { plan_summary: 'bad\u0007control' },
    { change_highlights: 'nope' },
    { change_highlights: [{ module: '', summary: 'x' }] },
    { change_highlights: [{ module: 'a', summary: 'b', files: ['/abs.js'] }] },
    { change_highlights: [{ module: 'a', summary: 'b', files: ['../escape.js'] }] },
    { change_highlights: [{ module: 'a', summary: 'b', files: ['a\\b.js'] }] },
    { change_highlights: [{ module: 'a', summary: 'b', extra: 1 }] },
    { change_highlights: Array.from({ length: 21 }, (_, i) => ({ module: `m${i}`, summary: 's' })) },
  ]) {
    assert.equal(validateTemplateInput(baseInput(bad)).ok, false, JSON.stringify(bad));
  }
  assert.equal(getPrReviewSchema().json_schema.properties.plan_summary.type, 'string');
  assert.equal(getPrReviewSchema().json_schema.properties.change_highlights.type, 'array');
});

test('REQ-W35-007: warnings propagate through sync/async compile, CLI and MCP', async (t) => {
  const input = baseInput({
    plan_summary: 'TBD',
    diff_summary: '+12 -3',
  });
  const sync = compilePrReviewInput(input);
  const asyncResult = await compilePrReviewInputAsync(input);
  for (const result of [sync, asyncResult]) {
    assert.equal(result.ok, true);
    const warnings = result.warnings.filter((w) => w.code === 'LOW_SIGNAL_SUMMARY');
    assert.deepEqual(
      warnings.map((w) => w.field),
      ['plan_summary', 'diff_summary'],
    );
  }

  const dir = tmpDir(t);
  const file = path.join(dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(input), 'utf8');

  const dryIo = captureIo();
  const dryCode = await sendMain(['--template', 'pr-review', '--request', file, '--dry-run', '--json'], {
    env: {},
    stdout: dryIo.stdout,
    stderr: dryIo.stderr,
  });
  assert.equal(dryCode, 0, dryIo.err);
  const dryResult = JSON.parse(dryIo.out);
  assert.equal(dryResult.ok, true);
  assert.deepEqual(
    dryResult.warnings.filter((w) => w.code === 'LOW_SIGNAL_SUMMARY').map((w) => w.field),
    ['plan_summary', 'diff_summary'],
  );

  const humanIo = captureIo();
  const humanCode = await sendMain(['--template', 'pr-review', '--request', file, '--dry-run'], {
    env: {},
    stdout: humanIo.stdout,
    stderr: humanIo.stderr,
  });
  assert.equal(humanCode, 0);
  assert.match(humanIo.err, /\[warn\] LOW_SIGNAL_SUMMARY:/);

  const liveIo = captureIo();
  const liveFile = path.join(dir, 'request-live.json');
  fs.writeFileSync(liveFile, JSON.stringify({ ...input, request_id: 'req_summary_live' }), 'utf8');
  const storeFile = path.join(dir, 'store.json');
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_summary_live' } }),
      },
    },
  };
  const liveCode = await sendMain(
    ['--template', 'pr-review', '--request', liveFile, '--chat-id', 'oc_test_chat', '--store', storeFile, '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: liveIo.stdout,
      stderr: liveIo.stderr,
      now: () => new Date('2026-12-15T14:00:00.000Z'),
    },
  );
  assert.equal(liveCode, 0, liveIo.err);
  const liveResult = JSON.parse(liveIo.out);
  assert.equal(liveResult.ok, true);
  assert.ok(liveResult.warnings.some((w) => w.code === 'LOW_SIGNAL_SUMMARY' && w.field === 'plan_summary'));

  const server = createMcpServer({ env: {} });
  const mcpDry = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input,
    dry_run: true,
  });
  assert.equal(mcpDry.ok, true);
  assert.ok(mcpDry.warnings.some((w) => w.code === 'LOW_SIGNAL_SUMMARY'));
});

test('REQ-W35-012: allow_input defaults to false across templates and is preserved when true', () => {
  const omitted = compilePrReviewInput(baseInput());
  assert.equal(omitted.request.allow_input, false);
  const elementsJson = JSON.stringify(omitted.card.body.elements);
  assert.equal(elementsJson.includes('"tag":"input"'), false);
  assert.equal(elementsJson.includes('"tag":"form"'), false);

  const explicit = compilePrReviewInput(baseInput({ allow_input: true }));
  assert.equal(explicit.request.allow_input, true);
  assert.ok(explicit.card.body.elements.some((e) => e.tag === 'form'));

  const invalid = compilePrReviewInput(baseInput({ allow_input: 'yes' }));
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.code === 'INVALID_TYPE' && e.field === 'allow_input'));
});
