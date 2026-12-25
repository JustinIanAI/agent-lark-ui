import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyIntentToCard,
  buildDefaultFeedDedupKey,
  buildFeedDedupContext,
  compileDecisionPayload,
  decorateDecisionCard,
  hasNewSecrets,
  resanitizeCompiledPayloadIfNeeded,
} from '../src/decision-pipeline.mjs';
import { main } from '../src/decision-send-cli.mjs';
import { sendDecisionRequest } from '../src/decision-send.mjs';
import { AUTHORIZATION_INDICATOR } from '../src/hitl-card.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';
import { createTemplateCatalog } from '../src/templates/index.mjs';
import { INFO_REQUEST_MINIMAL_EXAMPLE } from '../src/templates/info-request.mjs';
import { getSanitizeTelemetry, sanitizeTemplatePayload } from '../src/templates/sanitize.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-pipeline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: {
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      write: (chunk) => {
        err += String(chunk);
      },
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function prReviewInput(overrides = {}) {
  return {
    request_id: 'req_pipe_pr_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 77,
      title: 'Extract shared decision-send pipeline',
      url: 'https://github.com/acme/service/pull/77',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：共享出站流水线已对齐 MCP 与 CLI。',
    ci_status: { state: 'passed', summary: 'All checks green' },
    ...overrides,
  };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    response,
    result: response.result,
    payload: response.result?.structuredContent,
  };
}

function createMockClient(messageId = 'om_pipe_msg_1') {
  const created = [];
  const reactions = { list: 0, delete: 0, create: 0 };
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: messageId } };
        },
        patch: async () => ({ code: 0 }),
      },
      messageReaction: {
        list: async () => {
          reactions.list += 1;
          return { code: 0, data: { items: [] } };
        },
        delete: async () => {
          reactions.delete += 1;
          return { code: 0 };
        },
        create: async () => {
          reactions.create += 1;
          return { code: 0, data: { reaction_id: 'rx_done_1' } };
        },
      },
    },
  };
  return { client, created, reactions };
}

test('applyIntentToCard is defined only in src/decision-pipeline.mjs (zero copies in send.mjs, decision-send.mjs, and decision-send-cli.mjs)', () => {
  const pipelineSrc = fs.readFileSync(path.join(ROOT, 'src/decision-pipeline.mjs'), 'utf8');
  const mcpSendSrc = fs.readFileSync(path.join(ROOT, 'src/mcp/handlers/send.mjs'), 'utf8');
  const decisionSendSrc = fs.readFileSync(path.join(ROOT, 'src/decision-send.mjs'), 'utf8');
  const cliSendSrc = fs.readFileSync(path.join(ROOT, 'src/decision-send-cli.mjs'), 'utf8');

  assert.match(pipelineSrc, /export function applyIntentToCard\(/);
  assert.doesNotMatch(mcpSendSrc, /function applyIntentToCard\(/);
  assert.doesNotMatch(decisionSendSrc, /function applyIntentToCard\(/);
  assert.doesNotMatch(cliSendSrc, /function applyIntentToCard\(/);
  assert.doesNotMatch(
    pipelineSrc,
    /PR_REVIEW_TEMPLATE|compilePrReviewInputAsync/,
    'decision-pipeline must delegate via compileTemplateAsync, not PR_REVIEW_TEMPLATE special-casing',
  );
  assert.match(
    pipelineSrc,
    /import \{ isPlainObject \} from '\.\/internal\/utils\.mjs';/,
    'decision-pipeline reuses shared isPlainObject from src/internal/utils.mjs',
  );

  const card = {
    schema: '2.0',
    header: { template: 'blue', title: { tag: 'plain_text', content: 'Demo' } },
    body: { elements: [] },
  };
  const overridden = applyIntentToCard(card, 'warning');
  assert.equal(overridden.header.template, 'orange');
  assert.equal(card.header.template, 'blue', 'must not mutate input card');
});

test('live MCP send with template and allowed_approvers re-sanitizes mutated objects and attaches authorization badge once', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = createMockClient('om_mcp_once_1');
  const counts = { validate: 0, badge: 0 };

  const server = createMcpServer({
    env: {},
    config: {
      appId: 'cli_test_app',
      appSecret: 'sec_test_secret',
      webhookUrl: '',
      hitlStorePath: path.join(dir, 'store.json'),
    },
    client,
    sdk: {},
    pipelineHooks: {
      onValidatePayload: () => {
        counts.validate += 1;
      },
      onAttachAuthorizationBadge: () => {
        counts.badge += 1;
      },
    },
  });

  const res = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_mcp_once_1' }),
    chat_id: 'oc_mcp_once_chat',
    allowed_approvers: ['ou_approver_a1', 'ou_approver_b2'],
    dry_run: false,
  });

  assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true);
  assert.equal(
    counts.validate,
    2,
    're-validation must run fail-closed after allowed_approvers / attachAuthorizationBadgeToCard mutates request and card',
  );
  assert.equal(counts.badge, 1, 'attachAuthorizationBadgeToCard must run exactly once');
  assert.equal(created.length, 1);

  const sentCard = JSON.parse(created[0].data.content);
  assert.equal(sentCard.body.elements[0].content, AUTHORIZATION_INDICATOR);
  assert.ok(!JSON.stringify(sentCard).includes('ou_approver_a1'));
});

test('live MCP send of unmutated template with unchanged secrets runs payload sanitization and validation exactly once', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = createMockClient('om_mcp_single_pass_1');
  const counts = { validate: 0, badge: 0 };

  const server = createMcpServer({
    env: {},
    config: {
      appId: 'cli_test_app',
      appSecret: 'sec_single_pass_secret',
      webhookUrl: '',
      hitlStorePath: path.join(dir, 'store.json'),
    },
    client,
    sdk: {},
    pipelineHooks: {
      onValidatePayload: () => {
        counts.validate += 1;
      },
      onAttachAuthorizationBadge: () => {
        counts.badge += 1;
      },
    },
  });

  const before = getSanitizeTelemetry();
  const res = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_mcp_single_pass_1' }),
    chat_id: 'oc_mcp_single_pass_chat',
    dry_run: false,
  });
  const after = getSanitizeTelemetry();

  assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true);
  assert.equal(counts.validate, 1, 'unmutated template with unchanged secrets validates once');
  assert.equal(counts.badge, 0);
  assert.equal(
    after.payloadSanitizePassCount - before.payloadSanitizePassCount,
    1,
    'full MCP send of unmutated BaseDecisionTemplate runs sanitizeTemplatePayload once instead of four times',
  );
  assert.equal(created.length, 1);
});

test('live MCP send re-sanitizes when loadConfig introduces new secrets while still badging only once', async (t) => {
  const dir = tmpDir(t);
  const envFile = path.join(dir, '.env');
  const secretFromEnvFile = 'sec_loaded_from_env_file_xyz';
  fs.writeFileSync(envFile, `FEISHU_APP_ID=cli_env_file_app\nFEISHU_APP_SECRET=${secretFromEnvFile}\n`, 'utf8');

  const { client, created } = createMockClient('om_mcp_resanitize_1');
  const counts = { validate: 0, badge: 0 };

  const server = createMcpServer({
    env: {},
    envFile,
    storePath: path.join(dir, 'store.json'),
    client,
    sdk: {},
    pipelineHooks: {
      onValidatePayload: () => {
        counts.validate += 1;
      },
      onAttachAuthorizationBadge: () => {
        counts.badge += 1;
      },
    },
  });

  const res = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({
      request_id: 'req_mcp_resanitize_1',
      verdict_summary: `Leaked secret ${secretFromEnvFile} must be scrubbed.`,
    }),
    chat_id: 'oc_mcp_resanitize_chat',
    allowed_approvers: ['ou_approver_c3'],
    dry_run: false,
  });

  assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  assert.equal(counts.validate, 2, 're-validation runs when new secrets enter active set');
  assert.equal(counts.badge, 1, 'authorization badging still runs only once');
  assert.equal(created.length, 1);
  assert.ok(
    !created[0].data.content.includes(secretFromEnvFile),
    'secret loaded from envFile must be scrubbed from outbound card',
  );
});

test('CLI template send with --allowed-approvers preserves template Card 2.0 elements in both dry-run and live paths', async (t) => {
  const dir = tmpDir(t);
  const inputFile = path.join(dir, 'pr-review.json');
  fs.writeFileSync(inputFile, JSON.stringify(prReviewInput({ request_id: 'req_cli_tpl_badge' })), 'utf8');

  const baselineIo = captureIo();
  const baselineCode = await main(['--template', 'pr-review', '--request', inputFile, '--dry-run', '--json'], {
    env: {},
    stdout: baselineIo.stdout,
    stderr: baselineIo.stderr,
  });
  assert.equal(baselineCode, 0, baselineIo.err);
  const baseline = JSON.parse(baselineIo.out);

  const dryIo = captureIo();
  const dryCode = await main(
    [
      '--template',
      'pr-review',
      '--request',
      inputFile,
      '--allowed-approvers',
      'ou_cli_approver_1,ou_cli_approver_2',
      '--dry-run',
      '--json',
    ],
    { env: {}, stdout: dryIo.stdout, stderr: dryIo.stderr },
  );
  assert.equal(dryCode, 0, dryIo.err);
  const dryOut = JSON.parse(dryIo.out);

  assert.equal(
    dryOut.card.header.title.content,
    baseline.card.header.title.content,
    'CLI dry-run must preserve template header title instead of re-rendering via renderDecisionCard',
  );
  assert.equal(dryOut.card.body.elements[0].content, AUTHORIZATION_INDICATOR);
  assert.deepEqual(
    dryOut.card.body.elements.slice(1),
    baseline.card.body.elements,
    'CLI dry-run must preserve all template-compiled Card 2.0 elements',
  );
  assert.ok(!JSON.stringify(dryOut.card).includes('ou_cli_approver_1'));

  const storeFile = path.join(dir, 'store.json');
  const { client, created } = createMockClient('om_cli_tpl_badge_1');
  const liveIo = captureIo();
  const liveCode = await main(
    [
      '--template',
      'pr-review',
      '--request',
      inputFile,
      '--chat-id',
      'oc_cli_tpl_chat',
      '--store',
      storeFile,
      '--allowed-approvers',
      'ou_cli_approver_1,ou_cli_approver_2',
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'sec_test' },
      client,
      sdk: {},
      stdout: liveIo.stdout,
      stderr: liveIo.stderr,
    },
  );
  assert.equal(liveCode, 0, liveIo.err);
  assert.equal(created.length, 1);

  const sentCard = JSON.parse(created[0].data.content);
  assert.equal(
    sentCard.header.title.content,
    baseline.card.header.title.content,
    'CLI live send must preserve template header title',
  );
  assert.equal(sentCard.body.elements[0].content, AUTHORIZATION_INDICATOR);
  assert.deepEqual(
    sentCard.body.elements.slice(1),
    baseline.card.body.elements,
    'CLI live send must preserve all template-compiled Card 2.0 elements',
  );
  assert.ok(!JSON.stringify(sentCard).includes('ou_cli_approver_1'));

  const store = new HitlRequestStore({ filePath: storeFile });
  assert.deepEqual(store.get('req_cli_tpl_badge').request.allowed_approvers, [
    'ou_cli_approver_1',
    'ou_cli_approver_2',
  ]);
});

test('sendDecisionRequest with prebuiltCard and allowedApprovers preserves prebuilt Card 2.0 elements', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = createMockClient('om_prebuilt_badge_1');
  const prebuiltCard = {
    schema: '2.0',
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: '[Custom Template] Keep Me' },
    },
    body: {
      elements: [{ tag: 'markdown', content: 'Custom template body block' }],
    },
  };

  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_prebuilt_preserve_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Fallback title',
      summary: 'Fallback summary',
    },
    chatId: 'oc_prebuilt_chat',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-24T00:00:00.000Z',
    card: prebuiltCard,
    allowedApprovers: ['ou_prebuilt_1'],
  });

  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  const sentCard = JSON.parse(created[0].data.content);
  assert.equal(sentCard.header.title.content, '[Custom Template] Keep Me');
  assert.equal(sentCard.body.elements[0].content, AUTHORIZATION_INDICATOR);
  assert.deepEqual(sentCard.body.elements.slice(1), prebuiltCard.body.elements);
});

test('compileDecisionPayload delegates to catalog.compileTemplateAsync and default compileTemplateAsync across templates', async () => {
  const baseCatalog = createTemplateCatalog();
  const catalogCalls = [];
  const spyCatalog = {
    compileTemplateAsync: async (name, payload, ctx) => {
      catalogCalls.push({ name, ctx });
      return baseCatalog.compileTemplateAsync(name, payload, ctx);
    },
  };

  let infoAdapterCalls = 0;
  const infoAdapter = {
    name: 'pipeline-parity-info-adapter',
    async compose(blocks) {
      infoAdapterCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const actionsBlock = blocks.find((block) => block.type === 'actions');
      return [
        { type: 'summary', markdown: 'Pipeline async info adapter summary' },
        ...(actionsBlock ? [actionsBlock] : []),
      ];
    },
  };

  let prAdapterCalls = 0;
  const prAdapter = {
    name: 'pipeline-parity-pr-adapter',
    async compose(blocks) {
      prAdapterCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const actionsBlock = blocks.find((block) => block.type === 'actions');
      return [
        { type: 'summary', markdown: 'Pipeline async pr adapter summary' },
        ...(actionsBlock ? [actionsBlock] : []),
      ];
    },
  };

  // 1. Injected catalog delegates info-request via catalog.compileTemplateAsync with async adapter
  const infoRes = await compileDecisionPayload({
    catalog: spyCatalog,
    templateName: 'info-request',
    payload: INFO_REQUEST_MINIMAL_EXAMPLE,
    secrets: [],
    adapter: infoAdapter,
  });
  assert.equal(infoRes.ok, true);
  assert.equal(infoRes.isTemplate, true);
  assert.equal(catalogCalls.length, 1);
  assert.equal(catalogCalls[0].name, 'info-request');
  assert.equal(infoAdapterCalls, 1);
  assert.ok(
    JSON.stringify(infoRes.card).includes('Pipeline async info adapter summary'),
    'info-request must execute async ComposerAdapter through catalog.compileTemplateAsync',
  );

  // 2. Default registry compileTemplateAsync works when no catalog is injected
  const prRes = await compileDecisionPayload({
    templateName: 'pr-review',
    payload: prReviewInput({ request_id: 'req_default_async_pr_1' }),
    secrets: [],
    layoutHint: 'executive',
    capabilityProfile: FEISHU_CARD_V2_PROFILE,
    composerTimeoutMs: 500,
    adapter: prAdapter,
  });
  assert.equal(prRes.ok, true);
  assert.equal(prRes.isTemplate, true);
  assert.equal(prAdapterCalls, 1);
  assert.ok(
    JSON.stringify(prRes.card).includes('Pipeline async pr adapter summary'),
    'pr-review must execute async ComposerAdapter through default compileTemplateAsync',
  );

  // 3. Sync-only external template in catalog falls back cleanly via catalog.compileTemplateAsync
  const syncOnlyCatalog = createTemplateCatalog({
    external: [
      {
        name: 'sync-only-pipeline-test',
        compile(input) {
          return {
            ok: true,
            request: {
              request_id: input.request_id,
              source_bot: 'sync-bot',
              kind: 'approval',
              title: 'Sync template title',
              summary: 'Sync template summary',
            },
            card: {
              schema: '2.0',
              header: {
                template: 'blue',
                title: { tag: 'plain_text', content: 'Sync template title' },
              },
              body: {
                elements: [{ tag: 'markdown', content: 'Sync template body' }],
              },
            },
          };
        },
      },
    ],
  });
  const syncRes = await compileDecisionPayload({
    catalog: syncOnlyCatalog,
    templateName: 'sync-only-pipeline-test',
    payload: { request_id: 'req_sync_only_1' },
    secrets: [],
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.isTemplate, true);
  assert.equal(syncRes.request.request_id, 'req_sync_only_1');
});

test('MCP and CLI parity for compileTemplateAsync, feed_dedup metadata, and inbound ACK lifecycle', async (t) => {
  // 1. compileTemplateAsync parity with capabilityProfile & composerTimeoutMs
  const input = prReviewInput({ request_id: 'req_parity_pr_1' });
  const directCompiled = await compileDecisionPayload({
    catalog: createTemplateCatalog(),
    templateName: 'pr-review',
    payload: input,
    secrets: [],
    layoutHint: 'executive',
    capabilityProfile: FEISHU_CARD_V2_PROFILE,
    composerTimeoutMs: 500,
  });
  assert.equal(directCompiled.ok, true);
  assert.equal(directCompiled.isTemplate, true);

  const dir = tmpDir(t);
  const inputFile = path.join(dir, 'parity-pr.json');
  fs.writeFileSync(inputFile, JSON.stringify(input), 'utf8');

  const mcpServer = createMcpServer({ env: {} });
  const mcpPreview = await callTool(mcpServer, 1, 'send_decision_card', {
    template: 'pr-review',
    input,
    layout_hint: 'executive',
    dry_run: true,
  });
  assert.equal(mcpPreview.result.isError, false);

  const cliIo = captureIo();
  const cliCode = await main(
    [
      '--template',
      'pr-review',
      '--request',
      inputFile,
      '--layout-hint',
      'executive',
      '--capability-profile',
      'feishu_card_v2',
      '--composer-timeout',
      '500',
      '--dry-run',
      '--json',
    ],
    { env: {}, stdout: cliIo.stdout, stderr: cliIo.stderr },
  );
  assert.equal(cliCode, 0, cliIo.err);
  const cliPreview = JSON.parse(cliIo.out);
  assert.deepEqual(mcpPreview.payload.card, cliPreview.card);
  assert.deepEqual(mcpPreview.payload.blocks, cliPreview.blocks);

  // 2. feed_dedup context builder parity with mcp: vs cli: prefixes
  const sampleReq = {
    request_id: 'req_feed_parity_1',
    subject_id: 'subj_parity_9',
    kind: 'single_choice',
    urgency: 'warning',
  };
  const fakeDedup = { decide: () => ({ action: 'send' }) };
  const mcpFeed = buildFeedDedupContext({
    surfacePrefix: 'mcp',
    feedDedup: fakeDedup,
    chatId: 'oc_parity_chat',
    request: sampleReq,
  });
  const cliFeed = buildFeedDedupContext({
    surfacePrefix: 'cli',
    feedDedup: fakeDedup,
    chatId: 'oc_parity_chat',
    request: sampleReq,
  });

  assert.equal(mcpFeed.feedDedupKey, buildDefaultFeedDedupKey('mcp', sampleReq));
  assert.equal(cliFeed.feedDedupKey, buildDefaultFeedDedupKey('cli', sampleReq));
  assert.equal(mcpFeed.feedPriority, cliFeed.feedPriority);
  assert.equal(mcpFeed.feedUrgency, 'warning');
  assert.equal(cliFeed.feedUrgency, 'warning');
  assert.equal(mcpFeed.feedSubjectId, 'subj_parity_9');
  assert.equal(cliFeed.feedSubjectId, 'subj_parity_9');
  assert.equal(mcpFeed.feedEventType, cliFeed.feedEventType);

  // 3. Inbound ACK preflight, commit, and reaction parity across MCP and CLI
  const mcpInboxDir = path.join(dir, 'mcp-inbox');
  const cliInboxDir = path.join(dir, 'cli-inbox');
  const nowMs = 1_760_000_000_000;
  const seedInbox = (inboxDir, messageId) => {
    const inbox = createInboundInbox({
      dir: inboxDir,
      now: () => nowMs,
      coalesceMs: 0,
      scrubber: (text) => String(text ?? ''),
    });
    inbox.enqueue({
      message_id: messageId,
      chat_id: 'oc_ack_parity',
      chat_type: 'p2p',
      sender_open_id: 'ou_sender_1',
      message_type: 'text',
      text: 'please review',
      raw_content: JSON.stringify({ text: 'please review' }),
      mentions: [],
    });
    inbox.claimEnrichment(messageId, { at: nowMs });
    inbox.completeEnrichment(messageId, { text: 'please review', at: nowMs });
    const claimed = inbox.claimBatch('oc_ack_parity', { at: nowMs });
    const member = claimed.find((entry) => entry.message_id === messageId);
    inbox.markDispatched([messageId], {
      batchId: member.batch_id,
      leaseId: member.lease_id,
      at: nowMs,
    });
    return inbox;
  };
  seedInbox(mcpInboxDir, 'om_in_mcp_1');
  seedInbox(cliInboxDir, 'om_in_cli_1');

  const mcpMock = createMockClient('om_out_mcp_1');
  const mcpAckServer = createMcpServer({
    env: {},
    config: {
      appId: 'cli_test',
      appSecret: 'sec_test',
      webhookUrl: '',
      hitlStorePath: path.join(dir, 'mcp-store.json'),
      inboundInboxDir: mcpInboxDir,
    },
    client: mcpMock.client,
    sdk: {},
    inboxNow: () => nowMs + 1000,
  });
  const mcpAckRes = await callTool(mcpAckServer, 2, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_ack_mcp_1' }),
    chat_id: 'oc_ack_parity',
    ack_message_id: 'om_in_mcp_1',
    dry_run: false,
  });
  assert.equal(mcpAckRes.result.isError, false, JSON.stringify(mcpAckRes.payload));
  assert.deepEqual(mcpAckRes.payload.ack, {
    ok: true,
    message_id: 'om_in_mcp_1',
    status: 'acked',
  });
  assert.equal(mcpAckRes.payload.reaction.ok, true);
  assert.equal(mcpMock.reactions.create, 1);

  // Second MCP call with same ack_message_id short-circuits idempotently
  const mcpDupRes = await callTool(mcpAckServer, 3, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_ack_mcp_2' }),
    chat_id: 'oc_ack_parity',
    ack_message_id: 'om_in_mcp_1',
    dry_run: false,
  });
  assert.equal(mcpDupRes.payload.idempotent, true);
  assert.equal(mcpDupRes.payload.reason, 'already_acked');
  assert.equal(mcpMock.created.length, 1);

  const cliMock = createMockClient('om_out_cli_1');
  const cliAckIo = captureIo();
  const cliAckCode = await main(
    [
      '--template',
      'pr-review',
      '--request',
      inputFile,
      '--chat-id',
      'oc_ack_parity',
      '--store',
      path.join(dir, 'cli-store.json'),
      '--ack-message-id',
      'om_in_cli_1',
      '--json',
    ],
    {
      env: {
        FEISHU_APP_ID: 'cli_test',
        FEISHU_APP_SECRET: 'sec_test',
        AGENT_LARK_INBOUND_INBOX_DIR: cliInboxDir,
      },
      client: cliMock.client,
      sdk: {},
      inboxNow: () => nowMs + 1000,
      stdout: cliAckIo.stdout,
      stderr: cliAckIo.stderr,
    },
  );
  assert.equal(cliAckCode, 0, cliAckIo.err);
  const cliAckPayload = JSON.parse(cliAckIo.out);
  assert.deepEqual(cliAckPayload.ack, {
    ok: true,
    message_id: 'om_in_cli_1',
    status: 'acked',
  });
  assert.equal(cliAckPayload.reaction.ok, true);
  assert.equal(cliMock.reactions.create, 1);

  // Second CLI call with same ack_message_id short-circuits idempotently
  const cliDupIo = captureIo();
  const cliDupCode = await main(
    [
      '--template',
      'pr-review',
      '--request',
      inputFile,
      '--chat-id',
      'oc_ack_parity',
      '--store',
      path.join(dir, 'cli-store.json'),
      '--ack-message-id',
      'om_in_cli_1',
      '--json',
    ],
    {
      env: {
        FEISHU_APP_ID: 'cli_test',
        FEISHU_APP_SECRET: 'sec_test',
        AGENT_LARK_INBOUND_INBOX_DIR: cliInboxDir,
      },
      client: cliMock.client,
      sdk: {},
      inboxNow: () => nowMs + 2000,
      stdout: cliDupIo.stdout,
      stderr: cliDupIo.stderr,
    },
  );
  assert.equal(cliDupCode, 0, cliDupIo.err);
  const cliDupPayload = JSON.parse(cliDupIo.out);
  assert.equal(cliDupPayload.idempotent, true);
  assert.equal(cliDupPayload.reason, 'already_acked');
  assert.equal(cliMock.created.length, 1);
});

test('hasNewSecrets and resanitizeCompiledPayloadIfNeeded skip stamped unchanged payloads and re-sanitize unstamped, mutated, or expanded-secret payloads', () => {
  assert.equal(hasNewSecrets(['a', 'b'], ['b', 'a']), false);
  assert.equal(hasNewSecrets(['a'], ['a', 'c']), true);

  let validateCalls = 0;
  const rawReq = {
    request_id: 'req_resan_1',
    source_bot: 'bot',
    kind: 'approval',
    title: 'Title',
    summary: 'Summary',
  };
  const rawCard = {
    schema: '2.0',
    header: { template: 'blue', title: { tag: 'plain_text', content: 'Title' } },
    body: { elements: [] },
  };
  const stampedReq = sanitizeTemplatePayload(rawReq, ['sec_1']);
  const stampedCard = sanitizeTemplatePayload(rawCard, ['sec_1']);

  const skipped = resanitizeCompiledPayloadIfNeeded({
    request: stampedReq,
    card: stampedCard,
    isTemplate: true,
    previousSecrets: ['sec_1'],
    nextSecrets: ['sec_1'],
    hooks: {
      onValidatePayload: () => {
        validateCalls += 1;
      },
    },
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.resanitized, false);
  assert.equal(validateCalls, 0);

  // Unstamped objects must fail closed and re-sanitize even when secrets match.
  const unstamped = resanitizeCompiledPayloadIfNeeded({
    request: { ...rawReq, summary: 'leaked sec_1' },
    card: rawCard,
    isTemplate: true,
    previousSecrets: ['sec_1'],
    nextSecrets: ['sec_1'],
    hooks: {
      onValidatePayload: () => {
        validateCalls += 1;
      },
    },
  });
  assert.equal(unstamped.ok, true);
  assert.equal(unstamped.resanitized, true);
  assert.equal(validateCalls, 1);
  assert.ok(!unstamped.request.summary.includes('sec_1'));

  // Mutating a stamped card with applyIntentToCard invalidates its stamp.
  const intentCard = applyIntentToCard(stampedCard, 'warning');
  const intentResanitized = resanitizeCompiledPayloadIfNeeded({
    request: stampedReq,
    card: intentCard,
    isTemplate: true,
    previousSecrets: ['sec_1'],
    nextSecrets: ['sec_1'],
    hooks: {
      onValidatePayload: () => {
        validateCalls += 1;
      },
    },
  });
  assert.equal(intentResanitized.ok, true);
  assert.equal(intentResanitized.resanitized, true);
  assert.equal(validateCalls, 2);
  assert.equal(intentResanitized.card.header.template, 'orange');

  // Expanding secrets invalidates stamped payloads.
  const ran = resanitizeCompiledPayloadIfNeeded({
    request: sanitizeTemplatePayload({ ...rawReq, summary: 'contains sec_2' }, ['sec_1']),
    card: stampedCard,
    isTemplate: true,
    previousSecrets: ['sec_1'],
    nextSecrets: ['sec_1', 'sec_2'],
    hooks: {
      onValidatePayload: () => {
        validateCalls += 1;
      },
    },
  });
  assert.equal(ran.ok, true);
  assert.equal(ran.resanitized, true);
  assert.equal(validateCalls, 3);
  assert.ok(!ran.request.summary.includes('sec_2'));
});

test('decorateDecisionCard renders raw requests once and attaches badge for template cards once', () => {
  let badgeCalls = 0;
  const rawReq = {
    request_id: 'req_dec_raw_1',
    source_bot: 'bot',
    kind: 'approval',
    title: 'Raw Decision',
    summary: 'Raw summary',
  };
  const rawDecorated = decorateDecisionCard({
    request: rawReq,
    card: null,
    isTemplate: false,
    allowedApprovers: ['  ou_user_1  ', 'ou_user_1'],
    intent: 'error',
    hooks: {
      onAttachAuthorizationBadge: () => {
        badgeCalls += 1;
      },
    },
  });
  assert.equal(badgeCalls, 0, 'raw request renders via renderDecisionCard, not attachAuthorizationBadgeToCard');
  assert.deepEqual(rawDecorated.request.allowed_approvers, ['ou_user_1']);
  assert.equal(rawDecorated.card.header.template, 'red');
  assert.ok(JSON.stringify(rawDecorated.card).includes(AUTHORIZATION_INDICATOR));
});
