#!/usr/bin/env node
/**
 * Version consistency guard for agent-lark-ui (C2).
 * Zero-dependency; imports only Node builtins.
 */

import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
  'VERSION_PACKAGE_INVALID',
  'VERSION_LOCKFILE_MISMATCH',
  'VERSION_LOCKFILE_INVALID',
  'VERSION_MCP_MISMATCH',
  'VERSION_MCP_LITERAL_MISSING',
  'VERSION_UA_NOT_DYNAMIC',
  'VERSION_BIN_MISMATCH',
  'VERSION_MCP_INIT_MISMATCH',
  'VERSION_CHANGELOG_MISSING',
  'VERSION_RELEASE_NOTES_MISSING',
  'VERSION_DOC_STALE',
  'VERSION_TEST_LITERAL_STALE',
]);

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const USER_DOCS = ['README.md', 'docs/QUICKSTART.md', 'docs/INTEGRATIONS.md', 'docs/AGENT-ONBOARDING.md'];
const VERSION_TOKEN_RE = /\bv\d+\.\d+\.\d+\b/g;
const UNPUBLISHED_PHRASE = 'not yet published on the npm registry';
const RELEASE_NOTE_CONTRACTS = {
  '1.0.0': {
    headings: [
      '## Release summary',
      '## C1–C10 evidence matrix',
      '## Dual-TZ test results',
      '## Tarball manifest',
      '## Upgrade notes from v0.9.2',
      '## Verification',
    ],
    provenance: [
      ['Release date', /^Release date:\s*\d{4}-\d{2}-\d{2}\s*$/m],
      ['Base commit 478f2139', /Base commit:[^\n]*478f21394078b4e7cf856a59b7ea1777e9f811ef/],
      ['v0.9.2', /v0\.9\.2/],
      ['v0.9.2 tag ec6efb7c', /ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead/],
      ['contract baseline 2453be2e', /2453be2e38435d1611daec7ff0c84590404a71ae/],
    ],
  },
  '1.1.0': {
    headings: [
      '## Release summary',
      '## Evidence matrix',
      '## Dual-TZ test results',
      '## Tarball manifest',
      '## Upgrade notes from v1.0.0',
      '## Verification',
    ],
    provenance: [
      ['Release date', /^Release date:\s*\d{4}-\d{2}-\d{2}\s*$/m],
      ['Base commit ca42b10c', /Base commit:[^\n]*ca42b10c2477cd6148187adc920639ce1b512915/],
      ['v1.0.0', /v1\.0\.0/],
      ['PR #54 base', /PR #54/],
    ],
  },
};
const STALE_TEST_LITERAL = new RegExp('0' + '\\.' + '9' + '\\.' + '2');

function readText(root, rel) {
  try {
    return fs.readFileSync(path.resolve(root, rel), 'utf8');
  } catch {
    return null;
  }
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function push(findings, code, filePath, message, extra = {}) {
  findings.push({ code, path: filePath, message, ...extra });
}

function checkChangelog(text, version, findings) {
  if (text === null) {
    push(findings, 'VERSION_CHANGELOG_MISSING', 'CHANGELOG.md', 'CHANGELOG.md is missing');
    return;
  }
  const lines = text.split(/\r?\n/);
  const unreleasedIndex = lines.findIndex((line) => line.trim() === '## Unreleased');
  if (unreleasedIndex === -1) {
    push(findings, 'VERSION_CHANGELOG_MISSING', 'CHANGELOG.md', 'CHANGELOG.md is missing ## Unreleased');
    return;
  }
  let sectionStart = -1;
  for (let index = unreleasedIndex + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## [')) {
      sectionStart = index;
      break;
    }
  }
  if (sectionStart === -1) {
    push(findings, 'VERSION_CHANGELOG_MISSING', 'CHANGELOG.md', `CHANGELOG.md is missing the [${version}] section`);
    return;
  }
  const headingPattern = new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\] - \\d{4}-\\d{2}-\\d{2}$`);
  if (!headingPattern.test(lines[sectionStart].trim())) {
    push(
      findings,
      'VERSION_CHANGELOG_MISSING',
      'CHANGELOG.md',
      `first released section after Unreleased must be ## [${version}] - YYYY-MM-DD`,
    );
    return;
  }
  let end = lines.length;
  for (let index = sectionStart + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) {
      end = index;
      break;
    }
  }
  const body = lines.slice(sectionStart + 1, end).join('\n');
  if (!/\bWhy\b/i.test(body)) {
    push(findings, 'VERSION_CHANGELOG_MISSING', 'CHANGELOG.md', `CHANGELOG.md [${version}] section is missing Why`);
  }
  if (!/\bWhat\b/i.test(body)) {
    push(findings, 'VERSION_CHANGELOG_MISSING', 'CHANGELOG.md', `CHANGELOG.md [${version}] section is missing What`);
  }
}

function checkReleaseNotes(root, version, findings) {
  const rel = `docs/releases/v${version}.md`;
  const text = readText(root, rel);
  if (text === null) {
    push(findings, 'VERSION_RELEASE_NOTES_MISSING', rel, `release notes missing: ${rel}`);
    return;
  }
  if (!text.includes(`v${version}`)) {
    push(findings, 'VERSION_RELEASE_NOTES_MISSING', rel, `release notes must contain v${version}`);
  }
  const firstLine = text.split(/\r?\n/)[0] ?? '';
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`^# .*v${escapedVersion}(?:\\s|$)`).test(firstLine)) {
    push(findings, 'VERSION_RELEASE_NOTES_MISSING', rel, `release notes title must contain v${version}`);
  }
  const contract = RELEASE_NOTE_CONTRACTS[version];
  if (contract) {
    for (const [token, pattern] of contract.provenance) {
      if (!pattern.test(text)) {
        push(findings, 'VERSION_RELEASE_NOTES_MISSING', rel, `release notes missing provenance token: ${token}`);
      }
    }
    for (const heading of contract.headings) {
      if (!text.includes(heading)) {
        push(findings, 'VERSION_RELEASE_NOTES_MISSING', rel, `release notes missing section: ${heading}`);
      }
    }
  }
}

function scanStatic(root, expectedVersion, findings) {
  let pkg = null;
  const pkgText = readText(root, 'package.json');
  if (pkgText === null) {
    push(findings, 'VERSION_PACKAGE_INVALID', 'package.json', 'package.json is missing');
  } else {
    try {
      pkg = JSON.parse(pkgText);
    } catch {
      push(findings, 'VERSION_PACKAGE_INVALID', 'package.json', 'package.json is invalid JSON');
    }
  }
  if (pkg && (typeof pkg.version !== 'string' || !SEMVER_RE.test(pkg.version))) {
    push(findings, 'VERSION_PACKAGE_INVALID', 'package.json', 'package.json version must be strict semver');
    pkg = null;
  }
  const version = expectedVersion || (pkg ? pkg.version : null);
  if (!version || !SEMVER_RE.test(version)) {
    push(findings, 'VERSION_PACKAGE_INVALID', 'package.json', 'expected version is missing or invalid semver');
    return { version: null, pkg };
  }
  if (pkg && pkg.version !== version) {
    push(findings, 'VERSION_PACKAGE_INVALID', 'package.json', `package.json version ${pkg.version} does not equal expected ${version}`);
  }

  const lockText = readText(root, 'package-lock.json');
  if (lockText === null) {
    push(findings, 'VERSION_LOCKFILE_INVALID', 'package-lock.json', 'package-lock.json is missing');
  } else {
    let lock = null;
    try {
      lock = JSON.parse(lockText);
    } catch {
      push(findings, 'VERSION_LOCKFILE_INVALID', 'package-lock.json', 'package-lock.json is invalid JSON');
    }
    if (lock) {
      const rootVersion = lock.version;
      const pkgRootVersion = lock.packages && lock.packages[''] ? lock.packages[''].version : undefined;
      if (typeof rootVersion !== 'string' || typeof pkgRootVersion !== 'string') {
        push(findings, 'VERSION_LOCKFILE_INVALID', 'package-lock.json', 'lockfile root version fields are missing');
      } else if (rootVersion !== version || pkgRootVersion !== version) {
        push(
          findings,
          'VERSION_LOCKFILE_MISMATCH',
          'package-lock.json',
          `lockfile root versions must equal ${version}`,
        );
      }
    }
  }

  const mcpText = readText(root, 'src/mcp-server.mjs');
  if (mcpText === null) {
    push(findings, 'VERSION_MCP_LITERAL_MISSING', 'src/mcp-server.mjs', 'src/mcp-server.mjs is missing');
  } else {
    const match = /export const MCP_SERVER_VERSION = '([^']+)'/.exec(mcpText);
    if (!match) {
      push(findings, 'VERSION_MCP_LITERAL_MISSING', 'src/mcp-server.mjs', 'MCP_SERVER_VERSION literal is missing');
    } else if (match[1] !== version) {
      push(
        findings,
        'VERSION_MCP_MISMATCH',
        'src/mcp-server.mjs',
        `MCP_SERVER_VERSION ${match[1]} does not equal ${version}`,
      );
    }
  }

  const webhookText = readText(root, 'src/adapters/webhook.mjs');
  if (webhookText === null || !webhookText.includes('agent-lark-ui/${readPackageVersion({ packageRoot })}')) {
    push(
      findings,
      'VERSION_UA_NOT_DYNAMIC',
      'src/adapters/webhook.mjs',
      'webhook User-Agent must be derived dynamically from readPackageVersion',
    );
  }
  const srcFiles = listFiles(path.join(root, 'src'), path.join(root, 'src')).filter((rel) => rel.endsWith('.mjs'));
  for (const rel of srcFiles) {
    const text = readText(root, `src/${rel}`);
    if (text !== null && /agent-lark-ui\/\d/.test(text)) {
      push(findings, 'VERSION_UA_NOT_DYNAMIC', `src/${rel}`, 'hard-coded User-Agent version literal in src/');
    }
  }

  checkChangelog(readText(root, 'CHANGELOG.md'), version, findings);
  checkReleaseNotes(root, version, findings);

  for (const rel of USER_DOCS) {
    const text = readText(root, rel);
    if (text === null) {
      push(findings, 'VERSION_DOC_STALE', rel, `user doc missing: ${rel}`);
      continue;
    }
    if (!text.includes(`v${version}`)) {
      push(findings, 'VERSION_DOC_STALE', rel, `${rel} must reference v${version}`);
    }
    if (text.toLowerCase().includes(UNPUBLISHED_PHRASE)) {
      push(findings, 'VERSION_DOC_STALE', rel, `${rel} still contains unpublished wording`);
    }
    for (const match of text.matchAll(VERSION_TOKEN_RE)) {
      if (match[0] !== `v${version}`) {
        push(findings, 'VERSION_DOC_STALE', rel, `${rel} references stale version token: ${match[0]}`);
      }
    }
  }

  const testDir = path.join(root, 'test');
  if (fs.existsSync(testDir)) {
    for (const name of fs.readdirSync(testDir).sort()) {
      if (!name.endsWith('.mjs')) continue;
      const rel = `test/${name}`;
      const text = readText(root, rel) ?? '';
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if (STALE_TEST_LITERAL.test(lines[index])) {
          push(
            findings,
            'VERSION_TEST_LITERAL_STALE',
            rel,
            `${rel}:${index + 1} contains a stale 0.9.2 literal`,
            { line: index + 1 },
          );
        }
      }
    }
  }

  return { version, pkg };
}

function minimalEnv(tmpDir) {
  const home = path.join(tmpDir, 'home');
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'codex'), { recursive: true });
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CODEX_HOME: path.join(tmpDir, 'codex'),
    TMPDIR: tmpDir,
  };
}

function normalizeRun(result) {
  const stdout = typeof result?.stdout === 'string' ? result.stdout : (result?.stdout ? result.stdout.toString('utf8') : '');
  const stderr = typeof result?.stderr === 'string' ? result.stderr : (result?.stderr ? result.stderr.toString('utf8') : '');
  const status = result?.status !== undefined ? result.status : result?.code;
  return { status, stdout, stderr };
}

function runRuntimeChecks(root, version, spawn, findings) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-version-guard-'));
  try {
    const env = minimalEnv(tmpDir);
    const binDir = path.join(root, 'bin');
    if (!fs.existsSync(binDir)) {
      push(findings, 'VERSION_BIN_MISMATCH', 'bin', 'bin directory is missing');
      return;
    }
    const bins = fs.readdirSync(binDir).filter((name) => name.endsWith('.mjs')).sort();
    for (const name of bins) {
      const rel = `bin/${name}`;
      for (const flag of ['--version', '-v']) {
        let result;
        try {
          result = spawn(process.execPath, [path.join(root, rel), flag], {
            cwd: root,
            env,
            encoding: 'utf8',
            timeout: 10000,
          });
        } catch (error) {
          push(findings, 'VERSION_BIN_MISMATCH', rel, `${rel} ${flag} failed to spawn: ${error?.message ?? error}`);
          continue;
        }
        if (result?.error) {
          push(findings, 'VERSION_BIN_MISMATCH', rel, `${rel} ${flag} spawn error: ${result.error.message}`);
          continue;
        }
        const { status, stdout, stderr } = normalizeRun(result);
        if (status !== 0 || stdout !== `${version}\n` || stderr !== '') {
          push(
            findings,
            'VERSION_BIN_MISMATCH',
            rel,
            `${rel} ${flag} expected exit 0 and stdout "${version}\\n"; got exit ${status}, stdout ${JSON.stringify(stdout)}, stderr ${JSON.stringify(stderr)}`,
          );
        }
      }
    }
    const mcpRel = 'bin/agent-lark-mcp.mjs';
    if (fs.existsSync(path.join(root, mcpRel))) {
      const request = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'version-guard', version: '1.0' },
        },
      });
      let result;
      try {
        result = spawn(process.execPath, [path.join(root, mcpRel)], {
          cwd: root,
          env,
          encoding: 'utf8',
          input: `${request}\n`,
          timeout: 10000,
        });
      } catch (error) {
        push(findings, 'VERSION_MCP_INIT_MISMATCH', mcpRel, `MCP initialize failed to spawn: ${error?.message ?? error}`);
        return;
      }
      if (result?.error) {
        push(findings, 'VERSION_MCP_INIT_MISMATCH', mcpRel, `MCP initialize spawn error: ${result.error.message}`);
        return;
      }
      const { status, stdout } = normalizeRun(result);
      const line = stdout.split(/\r?\n/).find((entry) => entry.trim() !== '');
      let payload = null;
      if (line) {
        try {
          payload = JSON.parse(line);
        } catch {}
      }
      const info = payload?.result?.serverInfo;
      if (status !== 0 || !info || info.name !== 'agent-lark-ui' || info.version !== version) {
        push(
          findings,
          'VERSION_MCP_INIT_MISMATCH',
          mcpRel,
          `MCP initialize serverInfo must be { name: 'agent-lark-ui', version: '${version}' }`,
        );
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

export function runGuard({
  root = DEFAULT_ROOT,
  runRuntime = true,
  spawn = childProcess.spawnSync,
  expectedVersion = undefined,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const findings = [];
  const { version } = scanStatic(resolvedRoot, expectedVersion, findings);
  if (runRuntime && version) {
    runRuntimeChecks(resolvedRoot, version, spawn, findings);
  }
  findings.sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if ((a.line ?? 0) !== (b.line ?? 0)) return (a.line ?? 0) - (b.line ?? 0);
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
  return {
    ok: findings.length === 0,
    version: version ?? null,
    findings,
    summary: { rules: RULES.length, findings: findings.length },
  };
}

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, json: false, help: false, runRuntime: true, expectedVersion: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--skip-runtime') options.runRuntime = false;
    else if (arg === '--root' || arg === '--expected-version') {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new UsageError(`${arg} requires a value`);
      if (arg === '--root') options.root = next;
      else options.expectedVersion = next;
      index += 1;
    } else if (arg.startsWith('--root=') || arg.startsWith('--expected-version=')) {
      const [flag, value] = arg.split('=');
      if (!value) throw new UsageError(`${flag} requires a value`);
      if (flag === '--root') options.root = value;
      else options.expectedVersion = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

const USAGE = `Usage: node scripts/version-consistency-guard.mjs [--root <dir>] [--json] [--skip-runtime] [--expected-version <semver>] [--help]

Exit codes: 0 = OK, 1 = findings, 2 = usage error
`;

function isEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(SCRIPT_PATH);
  } catch {
    return path.resolve(entry) === SCRIPT_PATH;
  }
}

if (isEntrypoint()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(USAGE);
      process.exitCode = 0;
    } else {
      const result = runGuard({
        root: options.root,
        runRuntime: options.runRuntime,
        expectedVersion: options.expectedVersion,
      });
      if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) process.stdout.write(`version-consistency-guard: OK (${result.version})\n`);
      else {
        for (const finding of result.findings) {
          process.stdout.write(`${finding.code} ${finding.path}: ${finding.message}\n`);
        }
        process.stdout.write(`version-consistency-guard: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`version-consistency-guard: ${error?.message ?? String(error)}\n`);
    process.exitCode = 2;
  }
}
