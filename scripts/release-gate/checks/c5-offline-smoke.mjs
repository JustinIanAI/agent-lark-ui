import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from '../lib/sandbox.mjs';
import { createStageCollector, deepEqual, sortedKeys } from '../lib/check-helpers.mjs';

export const C5_SENTINELS = Object.freeze({
  appId: 'app_id_sentinel_gate_001',
  secret: 'secret-sentinel-gate-9f3a7c',
  chatId: 'oc_gate_sentinel_0001',
  webhookToken: 'webhook-sentinel-gate-77aa',
  webhookUrl: 'https://example.invalid/hook/webhook-sentinel-gate-77aa',
  operatorId: 'ou_gate_sentinel',
});

const DOCTOR_CHECK_ORDER = [
  'node_version',
  'package_version',
  'env_file',
  'app_id',
  'app_secret',
  'chat_id_default',
  'hitl_store',
  'store_writable',
  'webhook_url',
];

const DOCTOR_STATUSES = [
  ['node_version', 'ok'],
  ['package_version', 'ok'],
  ['env_file', 'ok'],
  ['app_id', 'ok'],
  ['app_secret', 'ok'],
  ['chat_id_default', 'ok'],
  ['hitl_store', 'warn'],
  ['store_writable', 'ok'],
  ['webhook_url', 'ok'],
];

export async function runC5({
  repoRoot = undefined,
  packageDir = undefined,
  keep = false,
  protectedRoots = [],
  fallbackInstall = null,
} = {}) {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c5-', keep });
  const stage = createStageCollector({
    id: 'c5',
    title: 'C5 offline tarball smoke',
    defaultFailureCode: 'C5_OUTPUT_ASSERTION_FAILED',
  });
  const { addCheck } = stage;
  const outputs = [];
  let ownedC4 = null;
  let effectivePackageDir = packageDir;
  let blockedAccesses = 0;
  const bin = (name) => path.join(effectivePackageDir, 'bin', `${name}.mjs`);
  try {
    if (!effectivePackageDir) {
      if (typeof fallbackInstall === 'function') {
        ownedC4 = await fallbackInstall();
      } else {
        const { runC4 } = await import('./c4-tarball-install.mjs');
        ownedC4 = await runC4({ repoRoot, retain: true, protectedRoots });
      }
      effectivePackageDir = ownedC4?.packageDir ?? null;
      if (!effectivePackageDir) {
        addCheck('package_dir', false, 'installed package directory unavailable', 'C5_COMMAND_FAILED');
        return stage.finalize(blockedAccesses);
      }
    }

    const envFile = path.join(sandbox.root, 'lark.env');
    fs.writeFileSync(
      envFile,
      [
        `LARK_APP_ID=${C5_SENTINELS.appId}`,
        `LARK_APP_SECRET=${C5_SENTINELS.secret}`,
        `FEISHU_CHAT_ID=${C5_SENTINELS.chatId}`,
        `AGENT_WEBHOOK_URL=${C5_SENTINELS.webhookUrl}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    fs.chmodSync(envFile, 0o600);
    const storePath = path.join(sandbox.root, 'store', 'hitl-requests.json');
    const packageRootReal = fs.realpathSync(effectivePackageDir);
    const defaultStorePath = path.join(packageRootReal, '.runtime', 'hitl-requests.json');

    const env = sandboxEnv(sandbox, { network: true, protectedRoots });
    assertIsolatedEnv(env, { sandbox, protectedRoots });

    // Network blocker self-test using a dedicated log path.
    const selfTestLog = path.join(sandbox.logs, 'network-selftest.log');
    const selfTestEnv = { ...env, GATE_NETWORK_LOG: selfTestLog };
    const selfTest = await runCommand({
      command: process.execPath,
      args: [
        '-e',
        "fetch('http://127.0.0.1:9').then(()=>{console.error('UNBLOCKED');process.exit(3)},(e)=>{console.error(e && e.code ? e.code : String(e));process.exit(7)})",
      ],
      cwd: sandbox.project,
      env: selfTestEnv,
      timeoutMs: 20000,
    });
    outputs.push(selfTest.stdout, selfTest.stderr);
    const selfTestBlocked =
      selfTest.code === 7 &&
      /GATE_NETWORK_BLOCKED/.test(selfTest.stderr) &&
      fs.existsSync(selfTestLog) &&
      fs.readFileSync(selfTestLog, 'utf8').trim().length > 0;
    addCheck(
      'blocker_selftest',
      selfTestBlocked,
      selfTestBlocked ? 'fetch blocked and logged' : `code=${selfTest.code} stderr=${redact(selfTest.stderr.trim())}`,
      'C5_NETWORK_BLOCKER_UNAVAILABLE',
    );

    const runBin = async (name, args, { expectCode = 0 } = {}) => {
      const result = await runCommand({
        command: process.execPath,
        args: ['--', bin(name), ...args],
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(result.stdout, result.stderr);
      return { ...result, expectedCode: expectCode };
    };
    const parseJson = (result) => {
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    };
    const record = (name, ok, detail, code) => addCheck(name, ok, detail, code);

    // ui_help
    {
      const help = await runBin('agent-lark-ui', ['--help']);
      const helpSub = await runBin('agent-lark-ui', ['help']);
      const names = ['init', 'doctor', 'setup', 'send', 'reply', 'bridge', 'mcp', 'inbox'];
      const ok =
        help.code === 0 &&
        helpSub.code === 0 &&
        names.every((name) => help.stdout.includes(name) && helpSub.stdout.includes(name));
      record(
        'ui_help',
        ok,
        ok ? '--help and help list subcommands' : `codes ${help.code}/${helpSub.code}`,
        'C5_COMMAND_FAILED',
      );
    }

    // doctor_local
    {
      const res = await runBin('agent-lark-ui', ['doctor', '--env-file', envFile, '--json']);
      const payload = parseJson(res);
      const keysOk = payload && deepEqual(sortedKeys(payload), ['checks', 'env_file', 'ok', 'store_path', 'version']);
      const checksList = Array.isArray(payload?.checks) ? payload.checks : [];
      const orderOk =
        payload?.checks?.length === 9 && checksList.every((check, index) => check.name === DOCTOR_CHECK_ORDER[index]);
      const statusesOk =
        payload?.checks?.length === 9 && checksList.every((check, index) => check.status === DOCTOR_STATUSES[index][1]);
      const noProbe = !checksList.some((check) => check?.name === 'token_probe');
      const noStore = !fs.existsSync(defaultStorePath) && !fs.existsSync(path.dirname(defaultStorePath));
      const storePathOk = payload?.store_path === defaultStorePath;
      const ok =
        res.code === 0 && keysOk && payload?.ok === true && orderOk && statusesOk && noProbe && noStore && storePathOk;
      record(
        'doctor_local',
        ok,
        ok
          ? 'doctor ok with 9 ordered checks; store untouched'
          : `code=${res.code} keys=${sortedKeys(payload).join(',')} order=${orderOk} statuses=${statusesOk} noStore=${noStore} storePathOk=${storePathOk}`,
      );
    }

    // templates_list
    {
      const res = await runBin('agent-lark-send', ['--list-templates', '--json']);
      const payload = parseJson(res);
      const expected = [
        'pr-review',
        'contract-change',
        'tech-decision',
        'execution-blocked',
        'info-request',
        'resource-coordination',
        'risk-authorization',
        'release-approval',
      ];
      const templates = payload?.templates?.map((item) => item.name ?? item);
      const ok =
        res.code === 0 &&
        deepEqual(sortedKeys(payload), ['ok', 'templates']) &&
        payload.ok === true &&
        Array.isArray(templates) &&
        expected.every((name) => templates.includes(name)) &&
        templates.length === 8;
      record(
        'templates_list',
        ok,
        ok ? '8 templates listed' : `code=${res.code} payload=${redact(res.stdout.slice(0, 200))}`,
      );
    }

    // template_schema
    {
      const res = await runBin('agent-lark-send', ['--template', 'pr-review', '--schema']);
      const payload = parseJson(res);
      const ok =
        res.code === 0 &&
        payload &&
        deepEqual(sortedKeys(payload), ['json_schema', 'minimal_example', 'schema_version', 'template']) &&
        payload.template === 'pr-review' &&
        payload.schema_version === '1.0';
      record(
        'template_schema',
        ok,
        ok ? 'bare template schema' : `code=${res.code} keys=${sortedKeys(payload).join(',')}`,
      );
    }

    // blocks_schema
    {
      const res = await runBin('agent-lark-send', ['--blocks-schema']);
      const payload = parseJson(res);
      const required = ['$defs', '$id', '$schema', 'description', 'items', 'maxItems', 'title', 'type'];
      const ok =
        res.code === 0 &&
        payload &&
        deepEqual(sortedKeys(payload), required) &&
        typeof payload.$schema === 'string' &&
        payload.$schema.includes('2020-12') &&
        typeof payload.$id === 'string' &&
        payload.$id.endsWith('/schemas/blocks-v1.json') &&
        payload.type === 'array';
      record(
        'blocks_schema',
        ok,
        ok ? 'bare blocks JSON schema' : `code=${res.code} keys=${sortedKeys(payload).join(',')}`,
      );
    }

    const expectDryRunSend = async (name, template, exampleName) => {
      const res = await runBin('agent-lark-send', [
        '--template',
        template,
        '--request',
        path.join(effectivePackageDir, 'examples', exampleName),
        '--dry-run',
        '--json',
      ]);
      const payload = parseJson(res);
      const ok =
        res.code === 0 &&
        payload &&
        deepEqual(sortedKeys(payload), ['blocks', 'card', 'card_schema', 'dry_run', 'ok', 'request_id', 'template']) &&
        payload.ok === true &&
        payload.dry_run === true &&
        payload.card_schema === '2.0' &&
        payload.template === template &&
        Array.isArray(payload.blocks) &&
        payload.blocks.length > 0 &&
        payload.card?.schema === '2.0' &&
        payload.message_id === undefined;
      record(
        name,
        ok,
        ok ? `${template} dry-run render ok` : `code=${res.code} payload=${redact(res.stdout.slice(0, 240))}`,
      );
    };
    await expectDryRunSend('send_pr_review_dry_run', 'pr-review', 'pr-review-request.json');
    await expectDryRunSend('send_release_approval_dry_run', 'release-approval', 'release-approval-request.json');

    // reply_card_dry_run
    {
      const res = await runBin('agent-lark-reply', [
        '--format',
        'card',
        '--title',
        'Offline smoke',
        '--text',
        'Hello',
        '--dry-run',
        '--json',
      ]);
      const payload = parseJson(res);
      let contentOk = false;
      try {
        contentOk = JSON.parse(payload?.payloads?.[0]?.content ?? '').schema === '2.0';
      } catch {}
      const ok =
        res.code === 0 &&
        payload &&
        deepEqual(sortedKeys(payload), [
          'card_schema',
          'chunks',
          'dry_run',
          'format',
          'ok',
          'payloads',
          'target',
          'warnings',
        ]) &&
        payload.ok === true &&
        payload.dry_run === true &&
        payload.target === null &&
        payload.format === 'card' &&
        payload.chunks === 1 &&
        payload.card_schema === '2.0' &&
        payload.payloads?.[0]?.msg_type === 'interactive' &&
        contentOk;
      record(
        'reply_card_dry_run',
        ok,
        ok ? 'reply card dry-run ok' : `code=${res.code} payload=${redact(res.stdout.slice(0, 240))}`,
      );
    }

    // table_dry_run
    {
      const res = await runBin('agent-lark-table', [
        '--table',
        path.join(effectivePackageDir, 'examples', 'table-native-metrics.json'),
        '--dry-run',
        '--json',
      ]);
      const payload = parseJson(res);
      const ok =
        res.code === 0 &&
        payload &&
        deepEqual(sortedKeys(payload), [
          'card',
          'card_schema',
          'dry_run',
          'message',
          'mode',
          'ok',
          'requested_mode',
          'table',
          'target',
        ]) &&
        payload.ok === true &&
        payload.dry_run === true &&
        payload.mode === 'native_table' &&
        payload.requested_mode === 'auto' &&
        payload.target === null &&
        payload.card_schema === '2.0' &&
        payload.card?.schema === '2.0';
      record(
        'table_dry_run',
        ok,
        ok ? 'table native dry-run ok' : `code=${res.code} payload=${redact(res.stdout.slice(0, 240))}`,
      );
    }

    // validation_structured
    {
      const invalidRequest = path.join(sandbox.root, 'invalid-request.json');
      fs.writeFileSync(invalidRequest, JSON.stringify({ request_id: 'req_gate_invalid' }), 'utf8');
      const res = await runBin(
        'agent-lark-send',
        ['--template', 'pr-review', '--request', invalidRequest, '--dry-run', '--json'],
        { expectCode: 2 },
      );
      const payload = parseJson(res);
      const missing = payload?.missing;
      const missingOk =
        Array.isArray(missing) &&
        missing.length > 0 &&
        missing.every(
          (entry) =>
            deepEqual(sortedKeys(entry), ['field', 'hint', 'why']) &&
            typeof entry.field === 'string' &&
            typeof entry.why === 'string' &&
            typeof entry.hint === 'string',
        );
      const ok =
        res.code === 2 &&
        payload &&
        deepEqual(sortedKeys(payload), ['code', 'missing', 'ok', 'template']) &&
        payload.ok === false &&
        payload.code === 'MISSING_REQUIRED_EVIDENCE' &&
        payload.template === 'pr-review' &&
        missingOk &&
        res.stderr.trim() === 'agent-lark-send: template "pr-review" validation failed (MISSING_REQUIRED_EVIDENCE).' &&
        !/\n\s+at /.test(res.stderr);
      record(
        'validation_structured',
        ok,
        ok ? 'structured validation error ok' : `code=${res.code} stderr=${redact(res.stderr.trim())}`,
      );
    }

    // store_readback
    {
      fs.mkdirSync(path.join(sandbox.root, 'lib'), { recursive: true });
      const harnessPath = path.join(sandbox.root, 'lib', 'store-harness.mjs');
      fs.writeFileSync(
        harnessPath,
        [
          "import assert from 'node:assert/strict';",
          `const pkg = ${JSON.stringify(effectivePackageDir)};`,
          `const { normalizeDecisionRequest, HitlRequestStore } = await import(\`file://\${pkg}/src/index.mjs\`);`,
          `const store = new HitlRequestStore({ filePath: ${JSON.stringify(storePath)} });`,
          "const req = normalizeDecisionRequest({ request_id: 'req_gate_c5', source_bot: 'release-gate', kind: 'approval', title: 'Offline smoke', summary: 'Offline store readback' });",
          'store.register(req, {});',
          "assert.equal(store.get('req_gate_c5').status, 'pending');",
          `store.resolve('req_gate_c5', { choice_id: 'approve', choice_label: 'Approve', input_text: '', operator_id: ${JSON.stringify(C5_SENTINELS.operatorId)}, resolved_at: '2026-12-21T00:00:00.000Z', event_id: 'evt_gate_sentinel' });`,
          "const resolved = store.getStatus('req_gate_c5');",
          "assert.equal(resolved.status, 'resolved');",
          'assert.equal(resolved.decision_resolved, true);',
          "assert.equal(resolved.resolution.choice_id, 'approve');",
          'process.stdout.write(JSON.stringify({ ok: true, status: resolved.status }));',
          '',
        ].join('\n'),
        'utf8',
      );
      const harness = await runCommand({
        command: process.execPath,
        args: [harnessPath, effectivePackageDir, storePath],
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(harness.stdout, harness.stderr);
      let harnessOk = harness.code === 0;
      try {
        harnessOk = harnessOk && JSON.parse(harness.stdout).ok === true;
      } catch {
        harnessOk = false;
      }
      const outbox = await runBin('agent-lark-send', ['--outbox-status', '--store', storePath, '--json']);
      const metrics = await runBin('agent-lark-send', ['--metrics', '--store', storePath, '--json']);
      const outboxJson = parseJson(outbox);
      const metricsJson = parseJson(metrics);
      const ok = harnessOk && outbox.code === 0 && outboxJson !== null && metrics.code === 0 && metricsJson !== null;
      record(
        'store_readback',
        ok,
        ok
          ? 'public API seed and CLI readback ok'
          : `harness=${harness.code} outbox=${outbox.code} metrics=${metrics.code}`,
        'C5_STORE_READBACK_FAILED',
      );
    }

    // network_zero
    {
      const networkLog = env.GATE_NETWORK_LOG;
      const lines = fs.existsSync(networkLog)
        ? fs
            .readFileSync(networkLog, 'utf8')
            .split(/\r?\n/)
            .filter((line) => line.trim() !== '')
        : [];
      const ok = lines.length === 0;
      record(
        'network_zero',
        ok,
        ok ? 'zero network attempts' : `${lines.length} network log line(s)`,
        'C5_NETWORK_ATTEMPTED',
      );
    }

    // secret_zero
    {
      const sentinels = [
        C5_SENTINELS.appId,
        C5_SENTINELS.secret,
        C5_SENTINELS.chatId,
        C5_SENTINELS.webhookToken,
        C5_SENTINELS.webhookUrl,
      ];
      const combined = outputs.join('\n');
      const leaked = sentinels.some((value) => combined.includes(value));
      record(
        'secret_zero',
        !leaked,
        leaked ? 'a sentinel value appeared in command output' : 'zero sentinel echo',
        'C5_SECRET_ECHOED',
      );
    }
  } catch (error) {
    addCheck('smoke', false, redact(String(error?.message ?? error)), 'C5_COMMAND_FAILED');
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
