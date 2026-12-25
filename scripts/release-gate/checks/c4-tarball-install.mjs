import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from '../lib/sandbox.mjs';
import { packTarball, installTarball, readInstalledPackage, listInstalledBins } from '../lib/tarball.mjs';

const EXPECTED_BINS = [
  'agent-lark-bridge',
  'agent-lark-image',
  'agent-lark-mcp',
  'agent-lark-reply',
  'agent-lark-send',
  'agent-lark-table',
  'agent-lark-ui',
];

function networkFailure(result) {
  const text = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`;
  return /EAI_AGAIN|ENOTFOUND|ECONN|ETIMEDOUT|ENETUNREACH|network|registry|fetch failed|404|403/i.test(text);
}

/**
 * @param {{ repoRoot?: string, keep?: boolean, retain?: boolean, offline?: boolean, protectedRoots?: string[] }} [options]
 */
export async function runC4({ repoRoot, keep = false, retain = false, offline = false, protectedRoots = [] } = {}) {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c4-', keep });
  const checks = [];
  const failures = [];
  const addCheck = (name, ok, detail = '', code = null) => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code: code ?? 'C4_INSTALL_FAILED', stage: 'c4', message: detail });
  };
  let packageDir = null;
  let tarballSha256 = null;
  let tarballFilename = null;
  let entryCount = 0;
  let repoVersion = null;
  let blockedAccesses = 0;
  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    repoVersion = rootPkg.version;
    const env = sandboxEnv(sandbox, { network: offline, protectedRoots });
    assertIsolatedEnv(env, { sandbox, protectedRoots });

    let packed = null;
    try {
      packed = await packTarball({ repoRoot, destDir: sandbox.pack, env });
      tarballSha256 = packed.sha256;
      tarballFilename = packed.filename;
      entryCount = Array.isArray(packed.files) ? packed.files.length : 0;
    } catch (error) {
      addCheck('pack_manifest', false, redact(String(error?.message ?? error)), 'C4_PACK_FAILED');
    }
    if (packed) {
      const manifestOk = Array.isArray(packed.files) && packed.files.length > 0;
      addCheck('pack_manifest', manifestOk, `entries=${entryCount}`, 'C4_PACK_FAILED');
      const expectedFilename = `agent-lark-ui-${repoVersion}.tgz`;
      const namingOk =
        packed.name === 'agent-lark-ui' && packed.version === repoVersion && packed.filename === expectedFilename;
      addCheck(
        'tarball_naming',
        namingOk,
        namingOk
          ? `${packed.name}@${packed.version} (${packed.filename})`
          : `unexpected ${packed.name}@${packed.version} (${packed.filename}); expected agent-lark-ui@${repoVersion} (${expectedFilename})`,
        'C4_TARBALL_NAME_INVALID',
      );
      let installResult;
      try {
        installResult = await installTarball({
          tarballPath: packed.tarballPath,
          projectDir: sandbox.project,
          env,
          offline,
          offlineDependenciesDir: offline ? path.join(repoRoot, 'node_modules') : null,
        });
      } catch (error) {
        installResult = { code: 1, stdout: '', stderr: String(error?.message ?? error) };
      }
      const installOk = installResult.code === 0;
      addCheck(
        'install',
        installOk,
        installOk
          ? offline
            ? 'installed offline into isolated sandbox project (network blocked)'
            : 'installed into isolated sandbox project'
          : redact(installResult.stderr.trim().split('\n').slice(-3).join(' | ')),
        installOk ? null : networkFailure(installResult) ? 'C4_NETWORK_UNAVAILABLE' : 'C4_INSTALL_FAILED',
      );
      if (installOk) {
        packageDir = path.join(sandbox.project, 'node_modules', 'agent-lark-ui');
        let installed = null;
        try {
          installed = readInstalledPackage(packageDir);
        } catch (error) {
          addCheck(
            'installed_version',
            false,
            redact(String(error?.message ?? error)),
            'C4_INSTALLED_VERSION_MISMATCH',
          );
        }
        if (installed) {
          const versionOk = installed.pkg.version === repoVersion;
          addCheck(
            'installed_version',
            versionOk,
            versionOk ? `version=${installed.pkg.version}` : `expected ${repoVersion}, got ${installed.pkg.version}`,
            'C4_INSTALLED_VERSION_MISMATCH',
          );
          const depPath = path.join(sandbox.project, 'node_modules', '@larksuiteoapi', 'node-sdk', 'package.json');
          const depOk = fs.existsSync(depPath);
          addCheck(
            'runtime_dependency',
            depOk,
            depOk ? '@larksuiteoapi/node-sdk present' : 'runtime dependency missing',
            'C4_DEPENDENCY_MISSING',
          );
          const excludedReleaseNotes = (Array.isArray(rootPkg.files) ? rootPkg.files : [])
            .filter((entry) => typeof entry === 'string' && entry.startsWith('!docs/releases/'))
            .map((entry) => entry.slice(1));
          const forbidden = [
            'test',
            'specs',
            'scripts',
            'package-lock.json',
            ...new Set([`docs/releases/v${repoVersion}.md`, 'docs/releases/v1.0.0.md', ...excludedReleaseNotes]),
          ].filter((rel) => fs.existsSync(path.join(packageDir, rel)));
          const hygieneOk = forbidden.length === 0;
          addCheck(
            'installed_tree_hygiene',
            hygieneOk,
            hygieneOk ? 'no forbidden entries in installed tree' : `forbidden entries: ${forbidden.join(', ')}`,
            'C4_INSTALLED_TREE_LEAK',
          );
          const bins = listInstalledBins(sandbox.project);
          const missingShims = EXPECTED_BINS.filter((name) => !fs.existsSync(path.join(bins.binDir, name)));
          const shimsOk = missingShims.length === 0 && EXPECTED_BINS.every((name) => bins.shims.includes(name));
          addCheck(
            'bin_shims',
            shimsOk,
            shimsOk ? '7 shims present' : `missing shims: ${missingShims.join(', ')}`,
            'C4_BIN_SHIM_MISSING',
          );
          const badTargets = [];
          for (const name of EXPECTED_BINS) {
            const target = bins.targets[name];
            if (!target || !fs.existsSync(target)) {
              badTargets.push(`${name}:missing`);
              continue;
            }
            const mode = fs.statSync(target).mode & 0o777;
            if (mode !== 0o755) badTargets.push(`${name}:mode=${mode.toString(8)}`);
          }
          const targetsOk = badTargets.length === 0;
          addCheck(
            'bin_targets',
            targetsOk,
            targetsOk ? '7 targets present mode 0755' : badTargets.join(', '),
            'C4_BIN_TARGET_MISSING',
          );

          const binEnv = sandboxEnv(sandbox, { network: offline, protectedRoots });
          assertIsolatedEnv(binEnv, { sandbox, protectedRoots });
          const versionProblems = [];
          for (const name of EXPECTED_BINS) {
            const shim = path.join(bins.binDir, name);
            const target = bins.targets[name];
            if (!fs.existsSync(shim) || !target) {
              versionProblems.push(`${name}:missing`);
              continue;
            }
            const shimRes = await runCommand({
              command: shim,
              args: ['--version'],
              cwd: sandbox.project,
              env: binEnv,
              timeoutMs: 15000,
            });
            if (shimRes.code !== 0 || shimRes.stdout !== `${repoVersion}\n` || shimRes.stderr.trim() !== '') {
              versionProblems.push(`${name}:shim`);
            }
            const directRes = await runCommand({
              command: process.execPath,
              args: ['--', target, '--version'],
              cwd: sandbox.project,
              env: binEnv,
              timeoutMs: 15000,
            });
            if (directRes.code !== 0 || directRes.stdout !== `${repoVersion}\n` || directRes.stderr.trim() !== '') {
              versionProblems.push(`${name}:direct`);
            }
          }
          const versionOkBins = versionProblems.length === 0;
          addCheck(
            'bin_version',
            versionOkBins,
            versionOkBins ? `7 bins report ${repoVersion}` : versionProblems.join(', '),
            'C4_BIN_VERSION_MISMATCH',
          );

          const helpProblems = [];
          for (const name of EXPECTED_BINS) {
            const shim = path.join(bins.binDir, name);
            if (!fs.existsSync(shim)) {
              helpProblems.push(`${name}:missing`);
              continue;
            }
            const res = await runCommand({
              command: shim,
              args: ['--help'],
              cwd: sandbox.project,
              env: binEnv,
              timeoutMs: 15000,
            });
            if (res.code !== 0 || res.stdout.trim() === '') helpProblems.push(`${name}:help`);
          }
          const helpOk = helpProblems.length === 0;
          addCheck('bin_help', helpOk, helpOk ? '7 bins help exit 0' : helpProblems.join(', '), 'C4_BIN_HELP_FAILED');

          const lsRes = await runCommand({
            command: 'npm',
            args: ['ls', '--prefix', sandbox.project, '--omit=dev', '--json'],
            cwd: sandbox.project,
            env,
            timeoutMs: 60000,
          });
          let lsProblems = [];
          if (lsRes.code !== 0) lsProblems.push('npm ls exited non-zero');
          try {
            const parsed = JSON.parse(lsRes.stdout);
            if (Array.isArray(parsed.problems) && parsed.problems.length > 0)
              lsProblems = lsProblems.concat(parsed.problems);
          } catch {
            if (lsRes.stdout.trim() !== '') lsProblems.push('npm ls JSON invalid');
          }
          const lsOk = lsProblems.length === 0;
          addCheck('npm_ls', lsOk, lsOk ? 'npm ls clean' : redact(lsProblems.join('; ')), 'C4_NPM_LS_FAILED');
        }
      }
    }
  } catch (error) {
    if (failures.length === 0) {
      addCheck('install', false, redact(String(error?.message ?? error)), 'C4_INSTALL_FAILED');
    }
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (!keep && !retain) sandbox.cleanup();
  }
  return {
    blockedAccesses,
    id: 'c4',
    title: 'C4 clean tarball install E2E',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    checks,
    failures,
    packageDir,
    sandboxRoot: sandbox.root,
    sandboxKept: keep || retain,
    cleanup: () => sandbox.cleanup(),
    tarballSha256,
    tarballFilename,
    entryCount,
  };
}
