import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectDecisionRequestTableWarnings, decorateDecisionCard } from '../src/decision-pipeline.mjs';
import { main as decisionSendMain } from '../src/decision-send-cli.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';
import {
  FULLWIDTH_PIPE_PSEUDO_TABLE_CODE as ROOT_FULLWIDTH_CODE,
  detectFullwidthPipePseudoTables as rootDetectFullwidthPipePseudoTables,
} from '../src/index.mjs';
import { MCP_TOOLS, createMcpServer } from '../src/mcp-server.mjs';
import {
  FULLWIDTH_PIPE_PSEUDO_TABLE_CODE,
  detectFullwidthPipePseudoTables,
  normalizeMarkdownForCard,
} from '../src/markdown-normalize.mjs';
import { buildPureReplyPayloads } from '../src/reply/card-builder.mjs';
import { INFO_REQUEST_MINIMAL_EXAMPLE } from '../src/templates/info-request.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pseudoSummaryLines(count = 8) {
  return Array.from(
    { length: count },
    (_, index) => `- Item ${index + 1}｜data: ${index + 1} records｜status: measurable｜gap: minor`,
  );
}

function baseDecisionRequest(overrides = {}) {
  return {
    request_id: 'req_table_nudge_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Table nudge request',
    summary: pseudoSummaryLines().join('\n'),
    ...overrides,
  };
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

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-table-nudge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('detectFullwidthPipePseudoTables reports fullwidth and box-drawing single-line matrices without rewriting', () => {
  const summary = pseudoSummaryLines(8).join('\n');
  const warning = detectFullwidthPipePseudoTables(summary, {
    field: 'summary',
    suggestion: 'Use tables[] or a narrow GFM table.',
  });
  assert.ok(warning);
  assert.equal(warning.code, FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(warning.field, 'summary');
  assert.equal(warning.count, 8);
  assert.equal(warning.suggestion, 'Use tables[] or a narrow GFM table.');
  assert.match(warning.message, /8 line/);

  const boxDrawing = detectFullwidthPipePseudoTables('Alpha │ Beta │ Gamma');
  assert.ok(boxDrawing);
  assert.equal(boxDrawing.code, FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(boxDrawing.count, 1);
  assert.match(boxDrawing.suggestion, /GFM/);

  const asciiTable = ['| A | B |', '| --- | --- |', '| one｜two｜three | x |'].join('\n');
  assert.equal(detectFullwidthPipePseudoTables(asciiTable), null);
});

test('FULLWIDTH_PIPE_PSEUDO_TABLE ignores fences, inline code, prose with one bar, and two-cell input', () => {
  const positive = detectFullwidthPipePseudoTables('Left｜middle｜right');
  assert.ok(positive);
  assert.equal(positive.count, 1);

  const ignored = [
    ['```text', 'Alpha｜Beta｜Gamma', '```'].join('\n'),
    ['~~~md', '- Item｜data｜status', '~~~'].join('\n'),
    'Inline `Alpha｜Beta｜Gamma` stays prose.',
    'Only one bar｜is fine.',
    'Two bars｜｜but only two non-empty cells.',
    ['| A | B |', '| --- | --- |', '| 1 | 2 |'].join('\n'),
  ];
  for (const input of ignored) {
    assert.equal(detectFullwidthPipePseudoTables(input), null, JSON.stringify(input));
  }
});

test('normalizeMarkdownForCard emits one counted FULLWIDTH_PIPE_PSEUDO_TABLE warning and stays idempotent', () => {
  const summary = pseudoSummaryLines(8).join('\n');
  const first = normalizeMarkdownForCard(summary, { profile: FEISHU_CARD_V2_PROFILE });
  assert.equal(first.text, summary, 'pseudo-table warning must not rewrite content');
  const warning = first.warnings.find((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.ok(warning);
  assert.equal(warning.count, 8);
  assert.equal(typeof warning.suggestion, 'string');
  assert.match(warning.suggestion, /GFM/);

  const second = normalizeMarkdownForCard(first.text, { profile: FEISHU_CARD_V2_PROFILE });
  assert.equal(second.text, first.text);
  assert.deepEqual(second.warnings, first.warnings);

  const excluded = normalizeMarkdownForCard(
    ['```text', 'Alpha｜Beta｜Gamma', '```', '', 'Inline `Alpha｜Beta｜Gamma` stays prose.'].join('\n'),
    { profile: FEISHU_CARD_V2_PROFILE },
  );
  assert.equal(
    excluded.warnings.some((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE),
    false,
    JSON.stringify(excluded.warnings),
  );
});

test('reply pipeline renders pseudo-table text as Markdown with a warning, and a 3-column GFM table as native table', () => {
  const summary = pseudoSummaryLines(8).join('\n');
  const pseudoPayloads = buildPureReplyPayloads({ text: summary, format: 'card', title: 'Before' });
  assert.equal(
    pseudoPayloads.warnings.some((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE),
    true,
  );
  const pseudoCard = JSON.parse(pseudoPayloads[0].content);
  assert.equal(
    pseudoCard.body.elements.some((element) => element.tag === 'table'),
    false,
  );

  const tableMarkdown = [
    '**Comparison matrix**',
    '',
    '| Metric | Data | Recommendation |',
    '| --- | --- | --- |',
    ...Array.from({ length: 8 }, (_, index) => `| Item ${index + 1} | ${index + 1} records | Keep |`),
  ].join('\n');
  const tablePayloads = buildPureReplyPayloads({ text: tableMarkdown, format: 'card', title: 'After' });
  assert.deepEqual(tablePayloads.warnings, []);
  const tableCard = JSON.parse(tablePayloads[0].content);
  const table = tableCard.body.elements.find((element) => element.tag === 'table');
  assert.ok(table);
  assert.equal(table.columns.length, 3);
  assert.equal(table.rows.length, 8);
  assert.equal(table.freeze_first_column, true);
});

test('decision request warnings cover summary and detail_markdown and decorateDecisionCard preserves card body', () => {
  const request = baseDecisionRequest({
    detail_markdown: ['### Details', '', 'Row A｜data: one｜status: ok', 'Row B｜data: two｜status: ok'].join('\n'),
  });
  const warnings = collectDecisionRequestTableWarnings(request);
  assert.equal(warnings.length, 2);
  const summaryWarning = warnings.find((entry) => entry.field === 'summary');
  const detailWarning = warnings.find((entry) => entry.field === 'detail_markdown');
  assert.ok(summaryWarning);
  assert.ok(detailWarning);
  assert.equal(summaryWarning.code, FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(summaryWarning.count, 8);
  assert.equal(detailWarning.code, FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(detailWarning.count, 2);
  assert.match(summaryWarning.suggestion, /request\.tables\[\]/);

  const decorated = decorateDecisionCard({ request, card: null, isTemplate: false });
  assert.equal(decorated.warnings.length, 2);
  assert.equal(
    decorated.card.body.elements.some((element) => element.tag === 'markdown' && element.content === request.summary),
    true,
  );
  assert.equal(JSON.stringify(decorated.card).includes('"tag":"table"'), false);
});

test('decision CLI dry-run and live send surface FULLWIDTH_PIPE_PSEUDO_TABLE warnings without blocking delivery', async (t) => {
  const dir = tmpDir(t);
  const requestFile = path.join(dir, 'request.json');
  const request = baseDecisionRequest({ summary: pseudoSummaryLines(3).join('\n') });
  fs.writeFileSync(requestFile, JSON.stringify(request), 'utf8');

  const dryIo = captureIo();
  const dryCode = await decisionSendMain(['--request', requestFile, '--dry-run', '--json'], {
    env: {},
    stdout: dryIo.stdout,
    stderr: dryIo.stderr,
  });
  assert.equal(dryCode, 0, dryIo.err);
  const dryResult = JSON.parse(dryIo.out);
  assert.equal(dryResult.ok, true);
  const dryWarning = dryResult.warnings.find((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.ok(dryWarning, JSON.stringify(dryResult.warnings));
  assert.equal(dryWarning.field, 'summary');
  assert.equal(dryWarning.count, 3);
  assert.equal(
    dryResult.card.body.elements.some((element) => element.tag === 'markdown' && element.content === request.summary),
    true,
  );

  const humanIo = captureIo();
  const humanCode = await decisionSendMain(['--request', requestFile, '--dry-run'], {
    env: {},
    stdout: humanIo.stdout,
    stderr: humanIo.stderr,
  });
  assert.equal(humanCode, 0, humanIo.err);
  assert.match(humanIo.err, /\[warn\] FULLWIDTH_PIPE_PSEUDO_TABLE:/);

  const storeFile = path.join(dir, 'store.json');
  const calls = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.push(args);
          return { code: 0, data: { message_id: 'om_table_nudge_sent' } };
        },
      },
    },
  };
  const liveIo = captureIo();
  const liveCode = await decisionSendMain(
    ['--request', requestFile, '--chat-id', 'oc_test_chat', '--store', storeFile, '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: liveIo.stdout,
      stderr: liveIo.stderr,
      now: () => new Date('2026-12-31T09:00:00.000Z'),
    },
  );
  assert.equal(liveCode, 0, liveIo.err);
  const liveResult = JSON.parse(liveIo.out);
  assert.equal(liveResult.ok, true);
  assert.equal(liveResult.message_id, 'om_table_nudge_sent');
  assert.equal(
    liveResult.warnings.some((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE),
    true,
  );
  assert.equal(calls.length, 1);
});

test('template decision sends emit one field-annotated warning instead of duplicating compile and request warnings', async (t) => {
  const dir = tmpDir(t);
  const input = structuredClone(INFO_REQUEST_MINIMAL_EXAMPLE);
  input.question = pseudoSummaryLines(8).join('\n');
  const inputFile = path.join(dir, 'info-request-input.json');
  fs.writeFileSync(inputFile, JSON.stringify(input), 'utf8');

  const cliIo = captureIo();
  const cliCode = await decisionSendMain(
    ['--template', 'info-request', '--request', inputFile, '--dry-run', '--json'],
    { env: {}, stdout: cliIo.stdout, stderr: cliIo.stderr },
  );
  assert.equal(cliCode, 0, cliIo.err);
  const cliResult = JSON.parse(cliIo.out);
  const cliWarnings = cliResult.warnings.filter((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(cliWarnings.length, 1, JSON.stringify(cliResult.warnings));
  assert.equal(cliWarnings[0].field, 'summary');
  assert.equal(cliWarnings[0].count, 8);

  const server = createMcpServer({ env: {} });
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: { template: 'info-request', input, dry_run: true },
    },
  });
  assert.ok(response && !response.error, JSON.stringify(response));
  const payload = response.result.structuredContent ?? JSON.parse(response.result.content[0].text);
  const mcpWarnings = payload.warnings.filter((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(mcpWarnings.length, 1, JSON.stringify(payload.warnings));
  assert.equal(mcpWarnings[0].field, 'summary');
  assert.equal(mcpWarnings[0].count, 8);
});

test('MCP send_decision_card preview surfaces decision warning and schema guides to tables[]', async () => {
  const server = createMcpServer({ env: {} });
  const request = baseDecisionRequest({
    request_id: 'req_table_nudge_mcp_1',
    summary: pseudoSummaryLines(4).join('\n'),
  });
  const tool = MCP_TOOLS.find((entry) => entry.name === 'send_decision_card');
  assert.ok(tool);
  assert.match(tool.description, /tables\[\]/);
  assert.match(tool.description, /FULLWIDTH_PIPE_PSEUDO_TABLE/);

  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'send_decision_card', arguments: { request, dry_run: true } },
  });
  assert.ok(response && !response.error, JSON.stringify(response));
  const payload = response.result.structuredContent ?? JSON.parse(response.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.dry_run, true);
  const warning = payload.warnings.find((entry) => entry.code === FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.ok(warning, JSON.stringify(payload.warnings));
  assert.equal(warning.field, 'summary');
  assert.equal(warning.count, 4);
  assert.equal(
    payload.card.body.elements.some((element) => element.tag === 'markdown' && element.content === request.summary),
    true,
  );
});

test('package root exports and repository docs record the table nudge contract and evolution case', () => {
  assert.equal(ROOT_FULLWIDTH_CODE, FULLWIDTH_PIPE_PSEUDO_TABLE_CODE);
  assert.equal(rootDetectFullwidthPipePseudoTables, detectFullwidthPipePseudoTables);

  const protocol = fs.readFileSync(path.join(ROOT, 'docs/protocol.md'), 'utf8');
  const skill = fs.readFileSync(path.join(ROOT, 'skills/agent-lark-ui/SKILL.md'), 'utf8');
  const caseStudy = fs.readFileSync(path.join(ROOT, 'docs/cases/fullwidth-pipe-pseudo-table.md'), 'utf8');
  assert.equal(protocol.includes('FULLWIDTH_PIPE_PSEUDO_TABLE'), true);
  assert.equal(protocol.includes('tables[]'), true);
  assert.equal(skill.includes('FULLWIDTH_PIPE_PSEUDO_TABLE'), true);
  assert.match(caseStudy, /24 fullwidth/i);
  assert.match(caseStudy, /3 × 8|3 columns × 8 rows/i);
  assert.match(caseStudy, /three-layer|Three-layer/i);
});
