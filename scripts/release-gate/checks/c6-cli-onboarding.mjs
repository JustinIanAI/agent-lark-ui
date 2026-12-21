import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, isInsideOrEqual, readHostAccessLog } from '../lib/sandbox.mjs';

export const C6_SENTINELS = Object.freeze({
  previousAppId: 'app_id_sentinel_gate_000',
  appId: 'app_id_sentinel_gate_001',
  changedAppId: 'app_id_sentinel_gate_002',
  secret: 'secret-sentinel-gate-9f3a7c',
  chatId: 'oc_gate_sentinel_0001',
  webhookToken: 'webhook-sentinel-gate-77aa',
  webhookUrl: 'https://example.invalid/hook/webhook-sentinel-gate-77aa',
});

const DOCTOR_ORDER = [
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

function sortedKeys(value) {
  return Object.keys(value ?? {}).sort();
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

export async function runC6({ repoRoot, packageDir, keep = false, protectedRoots = [] } = {}) {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c6-', keep });
  const checks = [];
  const failures = [];
  const outputs = [];
  let effectivePackageDir = packageDir;
  let blockedAccesses = 0;
  let ownedC4 = null;
  const addCheck = (name, ok, detail = '', code = 'C6_SETUP_FAILED') => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: 'c6', message: detail });
  };
  const uiBin = () => path.join(effectivePackageDir, 'bin', 'agent-lark-ui.mjs');
  try {
    if (!effectivePackageDir) {
      const { runC4 } = await import('./c4-tarball-install.mjs');
      ownedC4 = await runC4({ repoRoot, retain: true, protectedRoots });
      effectivePackageDir = ownedC4?.packageDir ?? null;
      if (!effectivePackageDir) {
        addCheck('package_dir', false, 'installed package directory unavailable', 'C6_PATH_ESCAPED');
        return finalize();
      }
    }
    const env = sandboxEnv(sandbox, { network: false, protectedRoots });
    assertIsolatedEnv(env, { sandbox, protectedRoots });
    const runUi = async (args) => {
      const result = await runCommand({
        command: process.execPath,
        args: ['--', uiBin(), ...args],
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(result.stdout, result.stderr);
      return result;
    };
    const parseJson = (result) => {
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    };

    const envPath = path.join(sandbox.home, '.config', 'agent-lark-ui', '.env');
    const packageRootReal = fs.realpathSync(effectivePackageDir);
    const storePathDefault = path.join(packageRootReal, '.runtime', 'hitl-requests.json');
    const defaultAbsent = () => !fs.existsSync(storePathDefault) && !fs.existsSync(path.dirname(storePathDefault));

    // doctor_missing_env
    {
      const missing = path.join(sandbox.root, 'missing.env');
      const res = await runUi(['doctor', '--env-file', missing, '--json']);
      const expectedStderr = `agent-lark-ui doctor: Env file not found: ${missing}\n`;
      const ok =
        res.code === 2 &&
        res.stdout === '' &&
        res.stderr === expectedStderr &&
        defaultAbsent();
      addCheck(
        'doctor_missing_env',
        ok,
        ok ? 'exit 2 with exact error line and empty stdout' : `code=${res.code} stdoutBytes=${res.stdout.length} stderr=${redact(res.stderr.trim())}`,
        'C6_DOCTOR_CONFIG_ERROR',
      );
    }

    // doctor_unconfigured_env
    {
      const emptyEnv = path.join(sandbox.root, 'empty.env');
      fs.writeFileSync(emptyEnv, '', { mode: 0o600 });
      const res = await runUi(['doctor', '--env-file', emptyEnv, '--json']);
      const payload = parseJson(res);
      const expectedStatuses = ['ok', 'ok', 'ok', 'fail', 'fail', 'warn', 'warn', 'ok', 'warn'];
      const checksList = Array.isArray(payload?.checks) ? payload.checks : [];
      const orderOk = checksList.length === 9 && checksList.every((c, i) => c.name === DOCTOR_ORDER[i]);
      const statusesOk = checksList.length === 9 && checksList.every((c, i) => c.status === expectedStatuses[i]);
      const noProbe = !checksList.some((c) => c?.name === 'token_probe');
      const ok =
        res.code === 1 &&
        payload &&
        deepEqual(sortedKeys(payload), ['checks', 'env_file', 'ok', 'store_path', 'version']) &&
        payload.ok === false &&
        orderOk &&
        statusesOk &&
        noProbe &&
        payload.store_path === storePathDefault &&
        defaultAbsent();
      addCheck(
        'doctor_unconfigured_env',
        ok,
        ok ? 'exit 1 with exact 9 statuses and zero writes' : `code=${res.code} keys=${sortedKeys(payload).join(',')} order=${orderOk} statuses=${statusesOk}`,
        'C6_DOCTOR_CONTRACT_MISMATCH',
      );
    }

    const initBase = [
      'init',
      '--env-file',
      envPath,
      '--app-id',
      C6_SENTINELS.appId,
      '--app-secret',
      C6_SENTINELS.secret,
      '--chat-id',
      C6_SENTINELS.chatId,
      '--webhook-url',
      C6_SENTINELS.webhookUrl,
      '--json',
    ];

    // init_create
    {
      const res = await runUi(initBase);
      const payload = parseJson(res);
      const exists = fs.existsSync(envPath);
      const fileMode = exists ? fs.statSync(envPath).mode & 0o777 : null;
      const parentMode = fs.existsSync(path.dirname(envPath)) ? fs.statSync(path.dirname(envPath)).mode & 0o777 : null;
      const keysOk =
        Array.isArray(payload?.keys) &&
        ['LARK_APP_ID', 'LARK_APP_SECRET', 'FEISHU_CHAT_ID', 'AGENT_WEBHOOK_URL'].every((key) => payload.keys.includes(key));
      const ok = res.code === 0 && payload?.ok === true && exists && fileMode === 0o600 && parentMode === 0o700 && keysOk;
      addCheck(
        'init_create',
        ok,
        ok ? 'env created mode 0600 in 0700 parent' : `code=${res.code} exists=${exists} fileMode=${fileMode?.toString(8)} parentMode=${parentMode?.toString(8)}`,
        'C6_INIT_FAILED',
      );
    }

    // init_refuse_existing
    {
      const beforeBytes = fs.existsSync(envPath) ? fs.readFileSync(envPath) : null;
      const beforeMtime = fs.existsSync(envPath) ? fs.statSync(envPath).mtimeMs : null;
      const res = await runUi(initBase);
      const payload = parseJson(res);
      const afterBytes = fs.existsSync(envPath) ? fs.readFileSync(envPath) : null;
      const afterMtime = fs.existsSync(envPath) ? fs.statSync(envPath).mtimeMs : null;
      const ok =
        res.code === 1 &&
        payload?.code === 'ENV_FILE_EXISTS' &&
        beforeBytes !== null &&
        afterBytes !== null &&
        beforeBytes.equals(afterBytes) &&
        beforeMtime === afterMtime;
      addCheck(
        'init_refuse_existing',
        ok,
        ok ? 'existing env refused with ENV_FILE_EXISTS; bytes/mtime unchanged' : `code=${res.code} payloadCode=${payload?.code} bytesSame=${beforeBytes?.equals(afterBytes)} mtimeSame=${beforeMtime === afterMtime}`,
        'C6_INIT_FAILED',
      );
    }

    // init_dry_run
    {
      const beforeBytes = fs.existsSync(envPath) ? fs.readFileSync(envPath) : null;
      const args = ['init', '--env-file', envPath, '--app-id', C6_SENTINELS.changedAppId, '--app-secret', C6_SENTINELS.secret, '--chat-id', C6_SENTINELS.chatId, '--webhook-url', C6_SENTINELS.webhookUrl, '--dry-run', '--force', '--json'];
      const res = await runUi(args);
      const payload = parseJson(res);
      const afterBytes = fs.existsSync(envPath) ? fs.readFileSync(envPath) : null;
      const ok = res.code === 0 && payload?.ok === true && payload?.dry_run === true && beforeBytes && afterBytes && beforeBytes.equals(afterBytes);
      addCheck('init_dry_run', ok, ok ? 'dry-run wrote nothing' : `code=${res.code} payload=${redact(res.stdout.slice(0, 160))}`, 'C6_INIT_FAILED');
    }

    // init_force
    {
      const args = ['init', '--env-file', envPath, '--app-id', C6_SENTINELS.changedAppId, '--app-secret', C6_SENTINELS.secret, '--chat-id', C6_SENTINELS.chatId, '--webhook-url', C6_SENTINELS.webhookUrl, '--force', '--json'];
      const res = await runUi(args);
      const payload = parseJson(res);
      const text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      const mode = fs.existsSync(envPath) ? fs.statSync(envPath).mode & 0o777 : null;
      const ok = res.code === 0 && payload?.ok === true && text.includes(`LARK_APP_ID=${C6_SENTINELS.changedAppId}`) && mode === 0o600;
      addCheck('init_force', ok, ok ? 'atomic --force update ok' : `code=${res.code} mode=${mode?.toString(8)}`, 'C6_INIT_FAILED');
    }

    // doctor_ok
    {
      const res = await runUi(['doctor', '--env-file', envPath, '--json']);
      const payload = parseJson(res);
      const expectedStatuses = ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'warn', 'ok', 'ok'];
      const checksList = Array.isArray(payload?.checks) ? payload.checks : [];
      const orderOk = checksList.length === 9 && checksList.every((c, i) => c.name === DOCTOR_ORDER[i]);
      const statusesOk = checksList.length === 9 && checksList.every((c, i) => c.status === expectedStatuses[i]);
      const noProbe = !checksList.some((c) => c?.name === 'token_probe');
      const storeAbsent = defaultAbsent();
      const ok =
        res.code === 0 &&
        payload &&
        deepEqual(sortedKeys(payload), ['checks', 'env_file', 'ok', 'store_path', 'version']) &&
        payload.ok === true &&
        orderOk &&
        statusesOk &&
        noProbe &&
        payload.store_path === storePathDefault &&
        storeAbsent;
      addCheck(
        'doctor_ok',
        ok,
        ok ? 'doctor ok with exact 9 statuses and zero writes' : `code=${res.code} order=${orderOk} statuses=${statusesOk} storeAbsent=${storeAbsent}`,
        storeAbsent ? 'C6_DOCTOR_CONTRACT_MISMATCH' : 'C6_DOCTOR_WROTE_STORE',
      );
    }

    // setup per client
    const mcpCommand = path.join(packageRootReal, 'bin', 'agent-lark-mcp.mjs');
    const expectedSkillFiles = listFilesRecursive(path.join(effectivePackageDir, 'skills', 'agent-lark-ui'));
    for (const client of ['codex', 'claude', 'cursor']) {
      const defaultPath =
        client === 'codex'
          ? path.join(sandbox.codexHome, 'config.toml')
          : client === 'claude'
            ? path.join(sandbox.project, '.mcp.json')
            : path.join(sandbox.home, '.cursor', 'mcp.json');
      const skillPath =
        client === 'codex'
          ? path.join(sandbox.codexHome, 'skills', 'agent-lark-ui')
          : client === 'claude'
            ? path.join(sandbox.home, '.claude', 'skills', 'agent-lark-ui')
            : path.join(sandbox.home, '.cursor', 'skills', 'agent-lark-ui');
      const base = ['setup', '--client', client, '--env-file', envPath, '--install-skill', '--json'];
      const canonicalOk = (filePath) => {
        if (!fs.existsSync(filePath)) return false;
        if (client === 'codex') {
          const expected = [
            '[mcp_servers.agent-lark-ui]',
            `command = ${JSON.stringify(mcpCommand)}`,
            'args = []',
            `env = { AGENT_ENV_FILE = ${JSON.stringify(envPath)} }`,
            '',
          ].join('\n');
          return fs.readFileSync(filePath, 'utf8') === expected;
        }
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          return deepEqual(parsed, {
            mcpServers: {
              'agent-lark-ui': {
                command: mcpCommand,
                args: [],
                env: { AGENT_ENV_FILE: envPath },
              },
            },
          });
        } catch {
          return false;
        }
      };
      const checkSkill = () => {
        const files = listFilesRecursive(skillPath);
        if (!deepEqual(files, expectedSkillFiles)) return false;
        for (const rel of expectedSkillFiles) {
          const src = fs.readFileSync(path.join(effectivePackageDir, 'skills', 'agent-lark-ui', rel));
          const dst = fs.readFileSync(path.join(skillPath, rel));
          if (!src.equals(dst)) return false;
        }
        const dirs = [skillPath, path.join(skillPath, 'references')];
        for (const dir of dirs) {
          if (fs.existsSync(dir) && (fs.statSync(dir).mode & 0o777) !== 0o700) return false;
        }
        return true;
      };

      let setupOk = true;
      let failCode = 'C6_SETUP_FAILED';
      let failDetail = '';
      // dry-run
      {
        const res = await runUi([...base, '--dry-run']);
        const payload = parseJson(res);
        const ok =
          res.code === 0 &&
          payload?.ok === true &&
          payload?.dry_run === true &&
          !fs.existsSync(defaultPath) &&
          !fs.existsSync(skillPath);
        addCheck(`setup_${client}_dry_run`, ok, ok ? 'dry-run wrote nothing' : `code=${res.code} payload=${redact(res.stdout.slice(0, 180))}`, 'C6_SETUP_FAILED');
        if (!ok) setupOk = false;
      }
      // first
      {
        const res = await runUi(base);
        const payload = parseJson(res);
        const exists = fs.existsSync(defaultPath);
        const mode = exists ? fs.statSync(defaultPath).mode & 0o777 : null;
        const configOk = canonicalOk(defaultPath);
        const skillOk = checkSkill();
        const skillFilesOk =
          expectedSkillFiles.length === 10 &&
          Array.isArray(payload?.skill_files) &&
          payload.skill_files.length === 10 &&
          deepEqual([...payload.skill_files].sort(), [...expectedSkillFiles].sort());
        const ok = res.code === 0 && payload?.ok === true && exists && mode === 0o600 && configOk && skillOk && skillFilesOk && payload?.skill_path === skillPath;
        addCheck(
          `setup_${client}_first`,
          ok,
          ok ? 'canonical config 0600 and 10 skill files installed' : `code=${res.code} mode=${mode?.toString(8)} configOk=${configOk} skillOk=${skillOk}`,
          skillOk ? 'C6_SETUP_FAILED' : 'C6_SKILL_COPY_MISMATCH',
        );
        if (!ok) {
          setupOk = false;
          failCode = skillOk ? 'C6_SETUP_FAILED' : 'C6_SKILL_COPY_MISMATCH';
          failDetail = `first-run configOk=${configOk} skillOk=${skillOk}`;
        }
      }
      // second
      {
        const beforeBytes = fs.existsSync(defaultPath) ? fs.readFileSync(defaultPath) : null;
        const beforeMtime = fs.existsSync(defaultPath) ? fs.statSync(defaultPath).mtimeMs : null;
        const res = await runUi(base);
        const payload = parseJson(res);
        const afterBytes = fs.existsSync(defaultPath) ? fs.readFileSync(defaultPath) : null;
        const afterMtime = fs.existsSync(defaultPath) ? fs.statSync(defaultPath).mtimeMs : null;
        const ok =
          res.code === 0 &&
          payload?.ok === true &&
          payload?.status === 'already_configured' &&
          payload?.config_changed === false &&
          beforeBytes &&
          afterBytes &&
          beforeBytes.equals(afterBytes) &&
          beforeMtime === afterMtime &&
          checkSkill();
        addCheck(
          `setup_${client}_second`,
          ok,
          ok ? 'idempotent already_configured; bytes/mtime unchanged' : `code=${res.code} status=${payload?.status} changed=${payload?.config_changed} mtimeSame=${beforeMtime === afterMtime}`,
          'C6_SETUP_FAILED',
        );
        if (!ok) setupOk = false;
      }
      // --out
      {
        const customDir = path.join(sandbox.root, 'custom');
        fs.mkdirSync(customDir, { recursive: true, mode: 0o700 });
        const outPath = path.join(customDir, `${client}.${client === 'codex' ? 'toml' : 'json'}`);
        const res = await runUi([...base, '--out', outPath]);
        const payload = parseJson(res);
        const ok =
          res.code === 0 &&
          payload?.ok === true &&
          payload?.config_path === outPath &&
          canonicalOk(outPath) &&
          isInsideOrEqual(outPath, sandbox.root);
        addCheck(
          `setup_${client}_out`,
          ok,
          ok ? '--out honored with canonical config' : `code=${res.code} configPathOk=${payload?.config_path === outPath} canonical=${canonicalOk(outPath)}`,
          'C6_SETUP_FAILED',
        );
        if (!ok) setupOk = false;
      }
      if (!setupOk && !failures.some((f) => f.code.startsWith('C6_SETUP_') || f.code === 'C6_SKILL_COPY_MISMATCH')) {
        failures.push({ code: failCode, stage: 'c6', message: failDetail || 'setup failed' });
      }
    }

    // secret echo scan
    {
      const sentinels = [
        C6_SENTINELS.previousAppId,
        C6_SENTINELS.appId,
        C6_SENTINELS.changedAppId,
        C6_SENTINELS.secret,
        C6_SENTINELS.chatId,
        C6_SENTINELS.webhookToken,
        C6_SENTINELS.webhookUrl,
      ];
      const combined = outputs.join('\n');
      const leaked = sentinels.some((value) => combined.includes(value));
      addCheck('secret_zero', !leaked, leaked ? 'a sentinel value appeared in command output' : 'zero sentinel echo', 'C6_SECRET_ECHOED');
    }
    // env_isolated
    {
      let ok = true;
      try {
        assertIsolatedEnv(env, { sandbox, protectedRoots, forbiddenValues: Object.values(C6_SENTINELS) });
      } catch {
        ok = false;
      }
      addCheck('env_isolated', ok, ok ? 'child env isolated' : 'child env leaked', 'C6_PATH_ESCAPED');
    }
  } catch (error) {
    if (error?.code === 'GATE_ENV_LEAK') addCheck('env_isolated', false, redact(error.message), 'C6_PATH_ESCAPED');
    else addCheck('onboarding', false, redact(String(error?.message ?? error)), 'C6_SETUP_FAILED');
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (ownedC4?.sandboxRoot && !keep) {
      try {
        fs.rmSync(ownedC4.sandboxRoot, { recursive: true, force: true });
      } catch {}
    }
    if (!keep) sandbox.cleanup();
  }
  return finalize();

  function finalize() {
    return {
      blockedAccesses,
      id: 'c6',
      title: 'C6 CLI onboarding E2E',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      checks,
      failures,
    };
  }
}

export function c6FailureCodes() {
  return [
    'C6_DOCTOR_CONFIG_ERROR',
    'C6_DOCTOR_CONTRACT_MISMATCH',
    'C6_DOCTOR_WROTE_STORE',
    'C6_INIT_FAILED',
    'C6_SETUP_FAILED',
    'C6_SKILL_COPY_MISMATCH',
    'C6_SECRET_ECHOED',
    'C6_PATH_ESCAPED',
  ];
}
