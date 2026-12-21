import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact, which } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from '../lib/sandbox.mjs';

export const C8_SENTINELS = Object.freeze({
  appId: 'app_id_sentinel_gate_001',
  secret: 'secret-sentinel-gate-9f3a7c',
  chatId: 'oc_gate_sentinel_0001',
  webhookToken: 'webhook-sentinel-gate-77aa',
});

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

function resolveMode(codexMode) {
  const raw = codexMode ?? process.env.GATE_CODEX_MODE ?? 'auto';
  if (raw === 'auto' || raw === 'required' || raw === 'skip') return raw;
  return 'auto';
}

export async function runC8({
  repoRoot,
  packageDir,
  codexMode,
  keep = false,
  protectedRoots = [],
} = {}) {
  const mode = resolveMode(codexMode);
  if (mode === 'skip') {
    return {
      blockedAccesses: 0,
      id: 'c8',
      title: 'C8 isolated CODEX_HOME Codex CLI MCP smoke',
      status: 'SKIP',
      code: 'C8_SKIPPED_BY_FLAG',
      checks: [{ name: 'codex_mode', status: 'SKIP', detail: 'skipped by --codex-mode skip' }],
      failures: [],
    };
  }
  const envBin = process.env.GATE_CODEX_BIN;
  const codexPath = envBin
    ? which(envBin, { PATH: '' })
    : which('codex', process.env);
  if (!codexPath) {
    if (mode === 'auto') {
      return {
        blockedAccesses: 0,
        id: 'c8',
        title: 'C8 isolated CODEX_HOME Codex CLI MCP smoke',
        status: 'SKIP',
        code: 'SKIPPED_CODEX_UNAVAILABLE',
        checks: [{ name: 'codex_binary', status: 'SKIP', detail: 'codex binary not found on PATH' }],
        failures: [],
      };
    }
    return {
      blockedAccesses: 0,
      id: 'c8',
      title: 'C8 isolated CODEX_HOME Codex CLI MCP smoke',
      status: 'FAIL',
      code: 'C8_CODEX_MISSING',
      checks: [{ name: 'codex_binary', status: 'FAIL', detail: 'codex binary not found on PATH' }],
      failures: [{ code: 'C8_CODEX_MISSING', stage: 'c8', message: 'codex binary not found on PATH' }],
    };
  }

  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c8-', keep });
  const checks = [];
  const failures = [];
  const outputs = [];
  let effectivePackageDir = packageDir;
  let blockedAccesses = 0;
  let ownedC4 = null;
  const addCheck = (name, ok, detail = '', code = 'C8_SETUP_FAILED') => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: 'c8', message: detail });
  };
  try {
    if (!effectivePackageDir) {
      const { runC4 } = await import('./c4-tarball-install.mjs');
      ownedC4 = await runC4({ repoRoot, retain: true, protectedRoots });
      effectivePackageDir = ownedC4?.packageDir ?? null;
      if (!effectivePackageDir) {
        addCheck('package_dir', false, 'installed package directory unavailable', 'C8_SETUP_FAILED');
        return finalize();
      }
    }
    const packageRootReal = fs.realpathSync(effectivePackageDir);
    const envFile = path.join(sandbox.root, 'lark.env');
    fs.writeFileSync(
      envFile,
      [
        `LARK_APP_ID=${C8_SENTINELS.appId}`,
        `LARK_APP_SECRET=${C8_SENTINELS.secret}`,
        `FEISHU_CHAT_ID=${C8_SENTINELS.chatId}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    fs.chmodSync(envFile, 0o600);
    const emptyCodexHome = path.join(sandbox.root, 'empty-codex-home');
    fs.mkdirSync(emptyCodexHome, { recursive: true, mode: 0o700 });
    fs.chmodSync(emptyCodexHome, 0o700);
    try {
      fs.chmodSync(sandbox.codexHome, 0o700);
    } catch {}

    const env = sandboxEnv(sandbox, { network: true, protectedRoots });
    assertIsolatedEnv(env, { sandbox, protectedRoots, forbiddenValues: Object.values(C8_SENTINELS) });
    const envEmpty = sandboxEnv(sandbox, {
      network: true,
      protectedRoots,
      env: { CODEX_HOME: emptyCodexHome },
    });
    assertIsolatedEnv(envEmpty, { sandbox, protectedRoots, forbiddenValues: Object.values(C8_SENTINELS) });

    // Explicitly record the native-binary exemption.
    addCheck(
      'native_binary_exemption',
      true,
      'codex is a native Rust binary that does not load the Node preload host guard; isolation relies on sandbox CODEX_HOME, bounded snapshot, and C10',
    );

    const uiBin = path.join(effectivePackageDir, 'bin', 'agent-lark-ui.mjs');
    const setupBase = ['--', uiBin, 'setup', '--client', 'codex', '--env-file', envFile, '--install-skill', '--json'];
    const expectedConfig = path.join(sandbox.codexHome, 'config.toml');
    const expectedSkillDir = path.join(sandbox.codexHome, 'skills', 'agent-lark-ui');
    const expectedSkillFiles = listFilesRecursive(path.join(effectivePackageDir, 'skills', 'agent-lark-ui'));
    const mcpCommand = path.join(packageRootReal, 'bin', 'agent-lark-mcp.mjs');

    // Dry-run writes nothing.
    {
      const res = await runCommand({
        command: process.execPath,
        args: [...setupBase, '--dry-run'],
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(res.stdout, res.stderr);
      let payload = null;
      try {
        payload = JSON.parse(res.stdout);
      } catch {}
      const ok =
        res.code === 0 &&
        payload?.ok === true &&
        payload?.dry_run === true &&
        !fs.existsSync(expectedConfig) &&
        !fs.existsSync(expectedSkillDir);
      addCheck(
        'setup_dry_run',
        ok,
        ok ? 'dry-run wrote nothing' : `code=${res.code} configExists=${fs.existsSync(expectedConfig)} skillExists=${fs.existsSync(expectedSkillDir)}`,
        'C8_SETUP_FAILED',
      );
    }

    // Real setup run.
    {
      const res = await runCommand({
        command: process.execPath,
        args: setupBase,
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(res.stdout, res.stderr);
      let payload = null;
      try {
        payload = JSON.parse(res.stdout);
      } catch {}
      const configExists = fs.existsSync(expectedConfig);
      const configMode = configExists ? fs.statSync(expectedConfig).mode & 0o777 : null;
      const skillDirExists = fs.existsSync(expectedSkillDir);
      const skillDirMode = skillDirExists ? fs.statSync(expectedSkillDir).mode & 0o777 : null;
      const files = listFilesRecursive(expectedSkillDir);
      const filesEqual =
        JSON.stringify(files) === JSON.stringify(expectedSkillFiles) &&
        files.length === 10 &&
        files.every((rel) => {
          const src = fs.readFileSync(path.join(effectivePackageDir, 'skills', 'agent-lark-ui', rel));
          const dst = fs.readFileSync(path.join(expectedSkillDir, rel));
          return src.equals(dst);
        });
      const configOk =
        res.code === 0 &&
        payload?.ok === true &&
        payload?.config_path === expectedConfig &&
        payload?.skill_path === expectedSkillDir &&
        configExists &&
        configMode === 0o600;
      addCheck(
        'setup_config',
        configOk,
        configOk ? 'codex config written mode 0600' : `code=${res.code} config=${payload?.config_path} mode=${configMode?.toString(8)}`,
        configExists ? 'C8_SETUP_FAILED' : 'C8_CONFIG_MISSING',
      );
      addCheck(
        'setup_skill',
        skillDirExists && skillDirMode === 0o700 && filesEqual && Array.isArray(payload?.skill_files) && payload.skill_files.length === 10,
        skillDirExists && skillDirMode === 0o700 && filesEqual
          ? '10 skill files byte-equal in 0700 dir'
          : `dir=${skillDirExists} mode=${skillDirMode?.toString(8)} filesEqual=${filesEqual} count=${files.length}`,
        'C8_SKILL_MISMATCH',
      );
    }

    const expectedTransport = {
      type: 'stdio',
      command: mcpCommand,
      args: [],
      env: { AGENT_ENV_FILE: envFile },
    };
    const transportOk = (entry) =>
      entry &&
      typeof entry === 'object' &&
      entry.name === 'agent-lark-ui' &&
      entry.enabled === true &&
      entry.transport &&
      entry.transport.type === 'stdio' &&
      entry.transport.command === expectedTransport.command &&
      JSON.stringify(entry.transport.args) === '[]' &&
      entry.transport.env &&
      entry.transport.env.AGENT_ENV_FILE === expectedTransport.env.AGENT_ENV_FILE;

    // codex mcp list --json
    {
      const res = await runCommand({
        command: codexPath,
        args: ['mcp', 'list', '--json'],
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(res.stdout, res.stderr);
      let parsed = null;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {}
      const listOk = res.code === 0 && Array.isArray(parsed);
      if (!listOk) {
        addCheck('codex_mcp_list', false, `code=${res.code} stderr=${redact(res.stderr.trim().slice(0, 200))}`, 'C8_CODEX_LIST_FAILED');
      } else {
        const entries = parsed.filter((entry) => entry?.name === 'agent-lark-ui');
        const ok = entries.length === 1 && parsed.length === 1 && transportOk(entries[0]);
        addCheck(
          'codex_mcp_list',
          ok,
          ok
            ? 'single agent-lark-ui stdio entry matches installed command/env'
            : entries.length === 0
              ? 'agent-lark-ui entry missing'
              : `entries=${parsed.length} transportOk=${transportOk(entries[0])}`,
          entries.length === 0 ? 'C8_CODEX_LIST_MISSING_SERVER' : 'C8_CODEX_TRANSPORT_MISMATCH',
        );
      }
      const hostHome = os.homedir();
      const leaked = hostHome && hostHome.length > 1 ? `${res.stdout}\n${res.stderr}`.includes(hostHome) : false;
      addCheck('codex_output_no_host_path', !leaked, leaked ? 'host home prefix appeared in codex output' : 'no host home prefix in codex output', 'C8_CODEX_TRANSPORT_MISMATCH');
    }

    // codex mcp get agent-lark-ui --json
    {
      const res = await runCommand({
        command: codexPath,
        args: ['mcp', 'get', 'agent-lark-ui', '--json'],
        cwd: sandbox.project,
        env,
        timeoutMs: 30000,
      });
      outputs.push(res.stdout, res.stderr);
      let parsed = null;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {}
      if (res.code !== 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        addCheck('codex_mcp_get', false, `code=${res.code} stderr=${redact(res.stderr.trim().slice(0, 200))}`, 'C8_CODEX_GET_FAILED');
      } else {
        const ok = transportOk(parsed);
        addCheck(
          'codex_mcp_get',
          ok,
          ok ? 'agent-lark-ui transport matches' : `name=${parsed.name} transportOk=${transportOk(parsed)}`,
          'C8_CODEX_TRANSPORT_MISMATCH',
        );
      }
    }

    // Empty CODEX_HOME isolation proof.
    {
      const res = await runCommand({
        command: codexPath,
        args: ['mcp', 'list', '--json'],
        cwd: sandbox.project,
        env: envEmpty,
        timeoutMs: 30000,
      });
      outputs.push(res.stdout, res.stderr);
      let parsed = null;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {}
      const ok = res.code === 0 && Array.isArray(parsed) && parsed.length === 0;
      addCheck(
        'codex_empty_home_isolation',
        ok,
        ok ? 'empty CODEX_HOME lists []' : `code=${res.code} payload=${redact(res.stdout.trim().slice(0, 160))}`,
        'C8_CODEX_ISOLATION_FAILED',
      );
    }

    // Sentinet echo and Node-child network log.
    {
      const sentinels = [C8_SENTINELS.appId, C8_SENTINELS.secret, C8_SENTINELS.chatId];
      const combined = outputs.join('\n');
      const leaked = sentinels.some((value) => combined.includes(value));
      addCheck('secret_zero', !leaked, leaked ? 'a sentinel value appeared in command output' : 'zero sentinel echo', 'C8_SETUP_FAILED');
    }
    {
      const logs = [env.GATE_NETWORK_LOG, envEmpty.GATE_NETWORK_LOG].filter(Boolean);
      const lines = [];
      for (const logPath of new Set(logs)) {
        if (fs.existsSync(logPath)) {
          lines.push(...fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== ''));
        }
      }
      addCheck('network_zero', lines.length === 0, lines.length === 0 ? 'zero Node-child network attempts' : `${lines.length} network log line(s)`, 'C8_NETWORK_ATTEMPTED');
    }
  } catch (error) {
    if (error?.code === 'GATE_ENV_LEAK') addCheck('env_isolated', false, redact(error.message), 'C8_SETUP_FAILED');
    else addCheck('codex', false, redact(String(error?.message ?? error)), 'C8_SETUP_FAILED');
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
      id: 'c8',
      title: 'C8 isolated CODEX_HOME Codex CLI MCP smoke',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      code: failures.length === 0 ? null : failures[0].code,
      checks,
      failures,
    };
  }
}

export function c8FailureCodes() {
  return [
    'C8_SKIPPED_BY_FLAG',
    'SKIPPED_CODEX_UNAVAILABLE',
    'C8_CODEX_MISSING',
    'C8_SETUP_FAILED',
    'C8_CONFIG_MISSING',
    'C8_SKILL_MISMATCH',
    'C8_CODEX_LIST_FAILED',
    'C8_CODEX_LIST_MISSING_SERVER',
    'C8_CODEX_TRANSPORT_MISMATCH',
    'C8_CODEX_GET_FAILED',
    'C8_CODEX_ISOLATION_FAILED',
    'C8_NETWORK_ATTEMPTED',
  ];
}
