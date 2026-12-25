import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from '../lib/sandbox.mjs';
import { createMcpClient } from '../lib/mcp-client.mjs';
import { createStageCollector, deepEqual, sortedKeys } from '../lib/check-helpers.mjs';

const TOOL_ORDER = [
  'list_decision_templates',
  'get_decision_template_schema',
  'get_ui_blocks_schema',
  'send_decision_card',
  'invalidate_decision_card',
  'cancel_decision_card',
  'mark_decision_applied',
  'mark_decision_failed',
  'get_decision_status',
  'get_decision_metrics',
  'wait_for_decision',
  'peek_inbound_inbox',
  'claim_inbound_batch',
  'ack_inbound_messages',
];

const SEND_PROPS = [
  'ack_lease_id',
  'ack_message_id',
  'allowed_approvers',
  'chat_id',
  'composer_adapter_name',
  'dry_run',
  'feed_dedup',
  'input',
  'intent',
  'layout_hint',
  'request',
  'store_path',
  'template',
];

const SENTINELS = {
  appId: 'app_id_sentinel_gate_001',
  secret: 'secret-sentinel-gate-9f3a7c',
  chat1: 'oc_gate_sentinel_0001',
  chat2: 'oc_gate_sentinel_0002',
  operatorId: 'ou_gate_sentinel',
  msg1: 'om_gate_0001',
  msg2: 'om_gate_0002',
};

function writeHarness(root, packageDir, name, code) {
  const dir = path.join(root, 'lib');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  fs.writeFileSync(file, code.join('\n'), { mode: 0o600 });
  return file;
}

export async function runC7({ repoRoot = undefined, packageDir = undefined, keep = false, protectedRoots = [] } = {}) {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c7-', keep });
  const stage = createStageCollector({
    id: 'c7',
    title: 'C7 MCP stdio E2E',
    defaultFailureCode: 'C7_TOOL_RESULT_MISMATCH',
  });
  const { addCheck } = stage;
  const outputs = [];
  let effectivePackageDir = packageDir;
  let blockedAccesses = 0;
  let ownedC4 = null;
  try {
    if (!effectivePackageDir) {
      const { runC4 } = await import('./c4-tarball-install.mjs');
      ownedC4 = await runC4({ repoRoot, retain: true, protectedRoots });
      effectivePackageDir = ownedC4?.packageDir ?? null;
      if (!effectivePackageDir) {
        addCheck('package_dir', false, 'installed package directory unavailable', 'C7_SPAWN_FAILED');
        return stage.finalize(blockedAccesses);
      }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(effectivePackageDir, 'package.json'), 'utf8'));
    const version = pkg.version;
    const envFile = path.join(sandbox.root, 'lark.env');
    fs.writeFileSync(envFile, `LARK_APP_ID=${SENTINELS.appId}\nLARK_APP_SECRET=${SENTINELS.secret}\n`, { mode: 0o600 });
    const storePath = path.join(sandbox.root, 'store', 'hitl-requests.json');
    const baseEnv = sandboxEnv(sandbox, {
      network: true,
      protectedRoots,
      env: {
        AGENT_ENV_FILE: envFile,
        AGENT_HITL_STORE: storePath,
      },
    });
    assertIsolatedEnv(baseEnv, { sandbox, protectedRoots, forbiddenValues: Object.values(SENTINELS) });
    const mcpBin = path.join(effectivePackageDir, 'bin', 'agent-lark-mcp.mjs');
    const callAndRecord = async (client, name, args) => {
      const out = await client.callTool(name, args);
      outputs.push(JSON.stringify(out.payload), out.response?.content?.[0]?.text ?? '');
      return out;
    };
    const closeClient = async (client) => {
      const info = await client.close();
      outputs.push(info.stderr ?? '');
      return info;
    };

    // Session A
    let clientA = null;
    try {
      clientA = createMcpClient({
        command: process.execPath,
        args: [mcpBin],
        env: baseEnv,
        cwd: sandbox.project,
        requestTimeoutMs: 20000,
      });
      const init = await clientA.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'release-gate', version: '1.0' },
      });
      const initOk =
        init?.protocolVersion === '2024-11-05' &&
        init?.serverInfo?.name === 'agent-lark-ui' &&
        init?.serverInfo?.version === version &&
        init?.capabilities?.tools?.listChanged === false &&
        typeof init?.instructions === 'string' &&
        init.instructions.trim().length > 0;
      addCheck(
        'initialize',
        initOk,
        initOk
          ? `serverInfo version ${version}`
          : `protocol=${init?.protocolVersion} server=${JSON.stringify(init?.serverInfo)}`,
        'C7_INITIALIZE_MISMATCH',
      );
      clientA.notify('notifications/initialized', {});
      const ping = await clientA.request('ping', {});
      addCheck(
        'ping',
        ping && typeof ping === 'object' && Object.keys(ping).length === 0,
        'ping returned {}',
        'C7_INITIALIZE_MISMATCH',
      );

      // tools/list + schemas
      const listed = await clientA.request('tools/list', {});
      const tools = Array.isArray(listed?.tools) ? listed.tools : [];
      const names = tools.map((tool) => tool.name);
      const orderOk = deepEqual(names, TOOL_ORDER);
      const closedOk =
        tools.length === 14 &&
        tools.every(
          (tool) =>
            tool.inputSchema?.type === 'object' &&
            tool.inputSchema?.additionalProperties === false &&
            typeof tool.description === 'string' &&
            tool.description.trim() !== '',
        );
      addCheck(
        'tools_list',
        orderOk && closedOk,
        orderOk && closedOk
          ? '14 tools in frozen order, all closed schemas'
          : `names=${names.join(',')} closed=${closedOk}`,
        'C7_TOOLS_LIST_MISMATCH',
      );
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      const sendTool = byName.get('send_decision_card');
      const sendProps = sortedKeys(sendTool?.inputSchema?.properties);
      const waitTool = byName.get('wait_for_decision');
      const waitProps = sortedKeys(waitTool?.inputSchema?.properties);
      const waitSchemaOk =
        deepEqual(waitProps, ['poll_interval_ms', 'request_id', 'store_path', 'timeout_ms']) &&
        deepEqual(waitTool?.inputSchema?.required, ['request_id']) &&
        waitTool?.inputSchema?.properties?.request_id?.pattern === '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' &&
        waitTool?.inputSchema?.properties?.request_id?.maxLength === 128 &&
        waitTool?.inputSchema?.properties?.timeout_ms?.minimum === 0 &&
        waitTool?.inputSchema?.properties?.timeout_ms?.maximum === 600000 &&
        waitTool?.inputSchema?.properties?.poll_interval_ms?.minimum === 10 &&
        waitTool?.inputSchema?.properties?.poll_interval_ms?.maximum === 5000;
      const metricsTool = byName.get('get_decision_metrics');
      const peekTool = byName.get('peek_inbound_inbox');
      const claimTool = byName.get('claim_inbound_batch');
      const ackTool = byName.get('ack_inbound_messages');
      const schemaOk =
        deepEqual(sendProps, SEND_PROPS) &&
        waitSchemaOk &&
        deepEqual(sortedKeys(metricsTool?.inputSchema?.properties), ['reconcile', 'since', 'store_path']) &&
        deepEqual(sortedKeys(peekTool?.inputSchema?.properties), ['chat_id', 'limit']) &&
        deepEqual(sortedKeys(claimTool?.inputSchema?.properties), ['chat_id', 'limit']) &&
        deepEqual(sortedKeys(ackTool?.inputSchema?.properties), ['lease_id', 'message_ids']) &&
        peekTool?.inputSchema?.properties?.limit?.minimum === 1 &&
        peekTool?.inputSchema?.properties?.limit?.maximum === 500 &&
        claimTool?.inputSchema?.properties?.limit?.minimum === 1 &&
        claimTool?.inputSchema?.properties?.limit?.maximum === 50 &&
        ackTool?.inputSchema?.properties?.message_ids?.minItems === 1 &&
        ackTool?.inputSchema?.properties?.message_ids?.maxItems === 500 &&
        deepEqual(ackTool?.inputSchema?.required, ['message_ids']);
      addCheck(
        'schema_constraints',
        schemaOk,
        schemaOk
          ? 'closed properties and bounds match frozen contract'
          : `sendProps=${sendProps.join(',')} waitSchemaOk=${waitSchemaOk}`,
        'C7_SCHEMA_MISMATCH',
      );

      // Deterministic tool calls
      {
        const res = await callAndRecord(clientA, 'list_decision_templates', {});
        const templates = res.payload?.templates?.map((item) => item.name ?? item) ?? [];
        const ok = res.response?.isError !== true && res.payload?.ok === true && templates.length === 8;
        addCheck(
          'list_decision_templates',
          ok,
          ok ? '8 templates' : `payload=${redact(JSON.stringify(res.payload).slice(0, 180))}`,
          'C7_TOOL_RESULT_MISMATCH',
        );
      }
      {
        const valid = await callAndRecord(clientA, 'get_decision_template_schema', { template: 'pr-review' });
        const unknown = await callAndRecord(clientA, 'get_decision_template_schema', { template: 'no-such-template' });
        const ok =
          valid.response?.isError !== true &&
          valid.payload?.template === 'pr-review' &&
          typeof valid.payload?.json_schema === 'object' &&
          unknown.response?.isError === true &&
          unknown.payload?.code === 'UNKNOWN_TEMPLATE';
        addCheck(
          'get_decision_template_schema',
          ok,
          ok ? 'valid schema and UNKNOWN_TEMPLATE' : `valid=${valid.payload?.code} unknown=${unknown.payload?.code}`,
          'C7_TOOL_RESULT_MISMATCH',
        );
      }
      {
        const res = await callAndRecord(clientA, 'get_ui_blocks_schema', {});
        const ok = res.response?.isError !== true && res.payload && typeof res.payload === 'object';
        addCheck(
          'get_ui_blocks_schema',
          ok,
          ok ? 'blocks schema returned' : 'blocks schema failed',
          'C7_TOOL_RESULT_MISMATCH',
        );
      }
      {
        const example = JSON.parse(
          fs.readFileSync(path.join(effectivePackageDir, 'examples', 'pr-review-request.json'), 'utf8'),
        );
        const dry = await callAndRecord(clientA, 'send_decision_card', {
          template: 'pr-review',
          input: example,
          dry_run: true,
          store_path: storePath,
        });
        const okDry =
          dry.response?.isError !== true &&
          dry.payload?.ok === true &&
          dry.payload?.dry_run === true &&
          dry.payload?.card_schema === '2.0' &&
          dry.payload?.card &&
          typeof dry.payload?.request_id === 'string' &&
          dry.payload?.message_id === undefined &&
          !fs.existsSync(storePath);
        addCheck(
          'send_decision_card_dry_run',
          okDry,
          okDry
            ? 'canonical dry-run ok, no store write'
            : `payload=${redact(JSON.stringify(dry.payload).slice(0, 220))}`,
          'C7_TOOL_RESULT_MISMATCH',
        );
        const invalid = await callAndRecord(clientA, 'send_decision_card', {
          template: 'pr-review',
          input: {},
          dry_run: true,
        });
        const missingOk =
          Array.isArray(invalid.payload?.missing) &&
          invalid.payload.missing.length > 0 &&
          invalid.payload.missing.every((entry) => deepEqual(sortedKeys(entry), ['field', 'hint', 'why']));
        const okInvalid =
          invalid.response?.isError === true &&
          deepEqual(sortedKeys(invalid.payload), ['code', 'missing', 'ok', 'template']) &&
          invalid.payload?.ok === false &&
          invalid.payload?.code === 'MISSING_REQUIRED_EVIDENCE' &&
          invalid.payload?.template === 'pr-review' &&
          missingOk &&
          !fs.existsSync(storePath);
        addCheck(
          'send_decision_card_invalid',
          okInvalid,
          okInvalid
            ? 'structured missing-evidence error, no store write'
            : `payload=${redact(JSON.stringify(invalid.payload).slice(0, 220))}`,
          'C7_TOOL_RESULT_MISMATCH',
        );
      }
      {
        const metrics = await callAndRecord(clientA, 'get_decision_metrics', { store_path: storePath });
        const p = metrics.payload;
        const okMetrics =
          metrics.response?.isError !== true &&
          p?.tool === 'get_decision_metrics' &&
          p?.counts_by_state &&
          [
            'sent',
            'resolved',
            'applied',
            'failed',
            'expired',
            'cancelled',
            'invalidated',
            'unauthorized_attempts',
          ].every((key) => key in p.counts_by_state) &&
          'closed_loop_rate' in p &&
          'response_latency_ms' in p &&
          'execution_latency_ms' in p &&
          'outbox' in p &&
          'unauthorized_attempts' in p;
        const before = fs.existsSync(storePath) ? fs.readFileSync(storePath) : null;
        const bad = await callAndRecord(clientA, 'get_decision_metrics', { since: 'bad-time', reconcile: true });
        const after = fs.existsSync(storePath) ? fs.readFileSync(storePath) : null;
        const okBad =
          bad.response?.isError === true &&
          bad.payload?.code === 'INVALID_TOOL_ARGUMENTS' &&
          (before === null ? after === null : after !== null && before.equals(after));
        addCheck(
          'get_decision_metrics',
          okMetrics && okBad,
          okMetrics && okBad
            ? 'metrics keys and invalid since'
            : `keys=${sortedKeys(p).join(',')} bad=${bad.payload?.code}`,
          'C7_METRICS_CONTRACT_MISMATCH',
        );
      }
      {
        // Seed pending and resolved records through public APIs.
        const harness = writeHarness(sandbox.root, effectivePackageDir, 'seed-store.mjs', [
          "import assert from 'node:assert/strict';",
          `const pkg = ${JSON.stringify(effectivePackageDir)};`,
          'const { normalizeDecisionRequest, HitlRequestStore } = await import(`file://${pkg}/src/index.mjs`);',
          `const store = new HitlRequestStore({ filePath: ${JSON.stringify(storePath)} });`,
          "const pending = normalizeDecisionRequest({ request_id: 'req_gate_pending', source_bot: 'release-gate', kind: 'approval', title: 'Gate', summary: 'Pending seed' });",
          'store.register(pending, {});',
          "const resolved = normalizeDecisionRequest({ request_id: 'req_gate_resolved', source_bot: 'release-gate', kind: 'approval', title: 'Gate', summary: 'Resolved seed' });",
          'store.register(resolved, {});',
          `store.resolve('req_gate_resolved', { choice_id: 'approve', choice_label: 'Approve', input_text: '', operator_id: ${JSON.stringify(SENTINELS.operatorId)}, resolved_at: '2026-12-21T00:00:00.000Z', event_id: 'evt_gate_sentinel' });`,
          "assert.equal(store.get('req_gate_pending').status, 'pending');",
          "assert.equal(store.get('req_gate_resolved').status, 'resolved');",
          '',
        ]);
        const seeded = await runCommand({
          command: process.execPath,
          args: [harness],
          cwd: sandbox.project,
          env: baseEnv,
          timeoutMs: 30000,
        });
        outputs.push(seeded.stdout, seeded.stderr);
        const seedOk = seeded.code === 0;
        const missing = await callAndRecord(clientA, 'wait_for_decision', {
          request_id: 'req_gate_missing',
          store_path: storePath,
          timeout_ms: 0,
        });
        const pending = await callAndRecord(clientA, 'wait_for_decision', {
          request_id: 'req_gate_pending',
          store_path: storePath,
          timeout_ms: 100,
          poll_interval_ms: 10,
        });
        const resolved = await callAndRecord(clientA, 'wait_for_decision', {
          request_id: 'req_gate_resolved',
          store_path: storePath,
          timeout_ms: 0,
        });
        const invalid = await callAndRecord(clientA, 'wait_for_decision', {
          request_id: 'x',
          timeout_ms: -1,
          store_path: storePath,
        });
        const okMissing =
          missing.response?.isError === true &&
          missing.payload?.ok === false &&
          missing.payload?.code === 'NOT_FOUND' &&
          missing.payload?.found === false &&
          missing.payload?.timed_out === false;
        const okPending =
          pending.response?.isError === false &&
          pending.payload?.ok === true &&
          pending.payload?.timed_out === true &&
          pending.payload?.code === 'TIMEOUT' &&
          pending.payload?.found === true &&
          pending.payload?.status === 'pending';
        const resolvedKeys = [
          'decision_resolved',
          'expired',
          'found',
          'ok',
          'poll_count',
          'request_id',
          'resolution',
          'status',
          'timed_out',
          'waited_ms',
        ];
        const okResolved =
          resolved.response?.isError === false &&
          resolvedKeys.every((key) => key in (resolved.payload ?? {})) &&
          resolved.payload?.ok === true &&
          resolved.payload?.found === true &&
          resolved.payload?.timed_out === false &&
          resolved.payload?.expired === false &&
          resolved.payload?.status === 'resolved' &&
          resolved.payload?.decision_resolved === true &&
          resolved.payload?.resolution?.choice_id === 'approve';
        const okInvalid = invalid.response?.isError === true && invalid.payload?.code === 'INVALID_TOOL_ARGUMENTS';
        const ok = seedOk && okMissing && okPending && okResolved && okInvalid;
        addCheck(
          'wait_for_decision',
          ok,
          ok
            ? 'missing, pending timeout, resolved terminal, invalid args'
            : `seed=${seedOk} missing=${okMissing} pending=${okPending} resolved=${okResolved} invalid=${okInvalid}`,
          'C7_WAIT_CONTRACT_MISMATCH',
        );
      }
      {
        // Inbox unconfigured
        const peek = await callAndRecord(clientA, 'peek_inbound_inbox', {});
        const claim = await callAndRecord(clientA, 'claim_inbound_batch', {});
        const ack = await callAndRecord(clientA, 'ack_inbound_messages', { message_ids: ['om_gate_sentinel'] });
        const ok = [peek, claim, ack].every(
          (entry) =>
            entry.response?.isError === true &&
            entry.payload?.ok === false &&
            entry.payload?.code === 'INBOX_NOT_CONFIGURED',
        );
        addCheck(
          'inbox_unconfigured',
          ok,
          ok
            ? 'all three inbox tools INBOX_NOT_CONFIGURED'
            : `codes=${[peek, claim, ack].map((e) => e.payload?.code).join(',')}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );
      }
      const infoA = await closeClient(clientA);
      clientA = null;
      const netA = fs.existsSync(baseEnv.GATE_NETWORK_LOG)
        ? fs.readFileSync(baseEnv.GATE_NETWORK_LOG, 'utf8').trim()
        : '';
      addCheck(
        'network_zero',
        netA === '',
        netA === '' ? 'zero network attempts in session A' : 'network log non-empty',
        'C7_NETWORK_ATTEMPTED',
      );
      if (infoA.protocolErrors?.length)
        addCheck('protocol_errors', false, infoA.protocolErrors.join('; '), 'C7_PROTOCOL_ERROR');
    } catch (error) {
      if (clientA) {
        try {
          await closeClient(clientA);
        } catch {}
      }
      addCheck(
        'session_a',
        false,
        redact(String(error?.message ?? error)),
        error?.code === 'MCP_PROTOCOL_ERROR' ? 'C7_PROTOCOL_ERROR' : 'C7_SPAWN_FAILED',
      );
    }

    // Session B: configured inbox
    try {
      const inboxDir = path.join(sandbox.root, 'inbox');
      const harness = writeHarness(sandbox.root, effectivePackageDir, 'seed-inbox.mjs', [
        "import assert from 'node:assert/strict';",
        `const pkg = ${JSON.stringify(effectivePackageDir)};`,
        'const { createInboundInbox } = await import(`file://${pkg}/src/index.mjs`);',
        "const t0 = Date.parse('2026-12-21T00:00:00.000Z');",
        `const inbox = createInboundInbox({ dir: ${JSON.stringify(inboxDir)}, now: () => t0, ackTimeoutMs: 60000, scrubber: (t) => String(t) });`,
        'const records = [',
        `  { message_id: ${JSON.stringify(SENTINELS.msg1)}, chat_id: ${JSON.stringify(SENTINELS.chat1)}, chat_type: 'p2p', sender_open_id: ${JSON.stringify(SENTINELS.operatorId)}, message_type: 'text', text: 'gate one' },`,
        `  { message_id: ${JSON.stringify(SENTINELS.msg2)}, chat_id: ${JSON.stringify(SENTINELS.chat2)}, chat_type: 'p2p', sender_open_id: ${JSON.stringify(SENTINELS.operatorId)}, message_type: 'text', text: 'gate two' },`,
        '];',
        'for (const record of records) {',
        '  inbox.enqueue(record);',
        '  inbox.claimEnrichment(record.message_id, { at: t0 });',
        '  inbox.completeEnrichment(record.message_id, { text: record.text, at: t0 });',
        '}',
        'assert.equal(inbox.peekUnacked({ limit: 50 }).total_batches, 2);',
        '',
      ]);
      const seeded = await runCommand({
        command: process.execPath,
        args: [harness],
        cwd: sandbox.project,
        env: baseEnv,
        timeoutMs: 30000,
      });
      outputs.push(seeded.stdout, seeded.stderr);
      addCheck(
        'inbox_seed',
        seeded.code === 0,
        seeded.code === 0 ? 'two enrichment-ready records seeded' : redact(seeded.stderr.trim()),
        'C7_INBOX_CONTRACT_MISMATCH',
      );
      const envB = sandboxEnv(sandbox, {
        network: true,
        protectedRoots,
        env: {
          AGENT_ENV_FILE: envFile,
          AGENT_HITL_STORE: storePath,
          AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
        },
      });
      assertIsolatedEnv(envB, { sandbox, protectedRoots, forbiddenValues: Object.values(SENTINELS) });
      const clientB = createMcpClient({
        command: process.execPath,
        args: [mcpBin],
        env: envB,
        cwd: sandbox.project,
        requestTimeoutMs: 20000,
      });
      try {
        await clientB.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'release-gate', version: '1.0' },
        });
        clientB.notify('notifications/initialized', {});
        const inboxFile = path.join(inboxDir, 'inbox.json');
        const readInboxBytes = () => {
          if (!fs.existsSync(inboxDir)) return null;
          const entries = fs
            .readdirSync(inboxDir)
            .sort()
            .map((name) => {
              const full = path.join(inboxDir, name);
              return fs.statSync(full).isFile() ? `${name}:${fs.readFileSync(full).toString('base64')}` : `${name}:dir`;
            });
          return entries.join('|');
        };
        const baseline = readInboxBytes();
        const peek1 = await callAndRecord(clientB, 'peek_inbound_inbox', { limit: 50 });
        const batches = peek1.payload?.batches ?? [];
        const okPeek1 =
          peek1.response?.isError !== true &&
          peek1.payload?.ok === true &&
          peek1.payload?.configured === true &&
          peek1.payload?.mode === 'peek' &&
          peek1.payload?.total_batches === 2 &&
          peek1.payload?.truncated === false &&
          batches.length === 2 &&
          batches.every((b) => b.state === 'received' && b.claimable === true && b.message_count === 1) &&
          deepEqual(
            batches.map((b) => b.message_ids[0]),
            [SENTINELS.msg1, SENTINELS.msg2],
          ) &&
          readInboxBytes() === baseline;
        addCheck(
          'inbox_peek_initial',
          okPeek1,
          okPeek1
            ? 'two claimable batches, read-only'
            : `payload=${redact(JSON.stringify(peek1.payload).slice(0, 240))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const claim1 = await callAndRecord(clientB, 'claim_inbound_batch', { limit: 1 });
        const lease1 = claim1.payload?.batches?.[0]?.lease_id ?? claim1.payload?.lease_id;
        const claim1Batch = claim1.payload?.batches?.[0] ?? claim1.payload?.claimed?.[0];
        const lease1v = claim1Batch?.lease_id ?? lease1;
        const okClaim1 =
          claim1.response?.isError !== true &&
          claim1.payload?.ok === true &&
          claim1.payload?.mode === 'claim' &&
          claim1.payload?.claimed_count === 1 &&
          (claim1Batch?.chat_id === SENTINELS.chat1 || claim1.payload?.batch?.chat_id === SENTINELS.chat1) &&
          typeof lease1v === 'string' &&
          lease1v.length > 0;
        addCheck(
          'inbox_claim_first',
          okClaim1,
          okClaim1
            ? 'first batch claimed with lease'
            : `payload=${redact(JSON.stringify(claim1.payload).slice(0, 260))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const wrongLease = await callAndRecord(clientB, 'ack_inbound_messages', {
          message_ids: [SENTINELS.msg1],
          lease_id: 'wrong-lease',
        });
        const okWrong =
          wrongLease.response?.isError === true &&
          wrongLease.payload?.ok === false &&
          deepEqual(wrongLease.payload?.acked, []) &&
          deepEqual(wrongLease.payload?.in_flight, [SENTINELS.msg1]) &&
          wrongLease.payload?.errors?.[0]?.code === 'INBOX_LEASE_MISMATCH' &&
          wrongLease.payload?.errors?.[0]?.message_id === SENTINELS.msg1;
        addCheck(
          'inbox_wrong_lease',
          okWrong,
          okWrong ? 'wrong lease rejected' : `payload=${redact(JSON.stringify(wrongLease.payload).slice(0, 240))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const ack1 = await callAndRecord(clientB, 'ack_inbound_messages', {
          message_ids: [SENTINELS.msg1],
          lease_id: lease1v,
        });
        const okAck1 =
          ack1.response?.isError !== true &&
          ack1.payload?.ok === true &&
          ack1.payload?.mode === 'ack' &&
          ack1.payload?.configured === true &&
          deepEqual(ack1.payload?.acked, [SENTINELS.msg1]) &&
          deepEqual(ack1.payload?.errors, []);
        addCheck(
          'inbox_ack_first',
          okAck1,
          okAck1 ? 'first batch acknowledged' : `payload=${redact(JSON.stringify(ack1.payload).slice(0, 240))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const beforeReack = readInboxBytes();
        const reack = await callAndRecord(clientB, 'ack_inbound_messages', { message_ids: [SENTINELS.msg1] });
        const okReack =
          reack.response?.isError !== true &&
          reack.payload?.ok === true &&
          deepEqual(reack.payload?.acked, []) &&
          deepEqual(reack.payload?.already_acked, [SENTINELS.msg1]) &&
          deepEqual(reack.payload?.errors, []) &&
          readInboxBytes() === beforeReack;
        addCheck(
          'inbox_reack',
          okReack,
          okReack ? 'idempotent re-ack' : `payload=${redact(JSON.stringify(reack.payload).slice(0, 240))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const claim2 = await callAndRecord(clientB, 'claim_inbound_batch', { limit: 1 });
        const claim2Batch = claim2.payload?.batches?.[0] ?? claim2.payload?.claimed?.[0] ?? claim2.payload?.batch;
        const lease2v = claim2Batch?.lease_id ?? claim2.payload?.batches?.[0]?.lease_id;
        const okClaim2 =
          claim2.response?.isError !== true &&
          claim2.payload?.ok === true &&
          claim2.payload?.claimed_count === 1 &&
          claim2Batch?.chat_id === SENTINELS.chat2 &&
          typeof lease2v === 'string' &&
          lease2v.length > 0;
        addCheck(
          'inbox_claim_second',
          okClaim2,
          okClaim2 ? 'second batch claimed' : `payload=${redact(JSON.stringify(claim2.payload).slice(0, 260))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );
        const ack2 = await callAndRecord(clientB, 'ack_inbound_messages', {
          message_ids: [SENTINELS.msg2],
          lease_id: lease2v,
        });
        const okAck2 =
          ack2.response?.isError !== true &&
          ack2.payload?.ok === true &&
          deepEqual(ack2.payload?.acked, [SENTINELS.msg2]);
        addCheck(
          'inbox_ack_second',
          okAck2,
          okAck2 ? 'second batch acknowledged' : `payload=${redact(JSON.stringify(ack2.payload).slice(0, 240))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const peekFinal = await callAndRecord(clientB, 'peek_inbound_inbox', { limit: 50 });
        const okFinal =
          peekFinal.response?.isError !== true &&
          peekFinal.payload?.ok === true &&
          peekFinal.payload?.total_batches === 0 &&
          deepEqual(peekFinal.payload?.batches, []) &&
          peekFinal.payload?.truncated === false;
        addCheck(
          'inbox_peek_final',
          okFinal,
          okFinal ? 'final peek empty' : `payload=${redact(JSON.stringify(peekFinal.payload).slice(0, 220))}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );

        const beforeInvalid = readInboxBytes();
        const inv1 = await callAndRecord(clientB, 'peek_inbound_inbox', { limit: 0 });
        const inv2 = await callAndRecord(clientB, 'peek_inbound_inbox', { limit: 501 });
        const inv3 = await callAndRecord(clientB, 'claim_inbound_batch', { limit: 0 });
        const invalidCases = [
          { entry: inv1, expectedWhy: 'must be >= 1' },
          { entry: inv2, expectedWhy: 'must be <= 500' },
          { entry: inv3, expectedWhy: 'must be >= 1' },
        ];
        const okInvalid =
          invalidCases.every(
            ({ entry, expectedWhy }) =>
              entry.response?.isError === true &&
              entry.payload?.ok === false &&
              entry.payload?.code === 'INVALID_TOOL_ARGUMENTS' &&
              typeof entry.payload?.tool === 'string' &&
              entry.payload.errors?.some((e) => e.path === 'arguments.limit' && String(e.why ?? '') === expectedWhy),
          ) && readInboxBytes() === beforeInvalid;
        addCheck(
          'inbox_invalid_limits',
          okInvalid,
          okInvalid
            ? 'bounds rejected without writes'
            : `codes=${[inv1, inv2, inv3].map((e) => e.payload?.code).join(',')}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );
        const ackEnvelope = ack2.payload ?? {};
        const okEnvelope = [
          'ok',
          'acked',
          'already_acked',
          'received',
          'in_flight',
          'dead_letter',
          'unknown',
          'errors',
        ].every((key) => key in ackEnvelope);
        addCheck(
          'inbox_ack_envelope',
          okEnvelope,
          okEnvelope ? 'ack envelope complete' : `keys=${sortedKeys(ackEnvelope).join(',')}`,
          'C7_INBOX_CONTRACT_MISMATCH',
        );
      } finally {
        const infoB = await closeClient(clientB);
        if (infoB.protocolErrors?.length)
          addCheck('protocol_errors_b', false, infoB.protocolErrors.join('; '), 'C7_PROTOCOL_ERROR');
      }
      const netB = fs.existsSync(envB.GATE_NETWORK_LOG) ? fs.readFileSync(envB.GATE_NETWORK_LOG, 'utf8').trim() : '';
      addCheck(
        'network_zero_b',
        netB === '',
        netB === '' ? 'zero network attempts in session B' : 'network log non-empty',
        'C7_NETWORK_ATTEMPTED',
      );
    } catch (error) {
      addCheck('session_b', false, redact(String(error?.message ?? error)), 'C7_INBOX_CONTRACT_MISMATCH');
    }

    // sentinel echo scan
    {
      const sentinels = [SENTINELS.appId, SENTINELS.secret];
      const combined = outputs.join('\n');
      const leaked = sentinels.some((value) => combined.includes(value));
      addCheck(
        'secret_zero',
        !leaked,
        leaked ? 'a sentinel value appeared in tool output' : 'zero sentinel echo',
        'C7_SECRET_ECHOED',
      );
    }
  } catch (error) {
    addCheck('mcp', false, redact(String(error?.message ?? error)), 'C7_SPAWN_FAILED');
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (ownedC4?.sandboxRoot && !keep) {
      try {
        fs.rmSync(ownedC4.sandboxRoot, { recursive: true, force: true });
      } catch {}
    }
    if (!keep) sandbox.cleanup();
  }
  return stage.finalize(blockedAccesses);
}
