import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { runCommand, which, redact } from './lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from './lib/sandbox.mjs';
import { protectedRoots, takeSnapshot } from './lib/host-snapshot.mjs';
import { createStage, createReport, finalizeReport, printReport } from './lib/report.mjs';
import { runC4 } from './checks/c4-tarball-install.mjs';
import { runC5 } from './checks/c5-offline-smoke.mjs';
import { runC6 } from './checks/c6-cli-onboarding.mjs';
import { runC7 } from './checks/c7-mcp-stdio.mjs';
import { runC8 } from './checks/c8-codex-cli.mjs';
import { runC9 } from './checks/c9-evidence.mjs';
import { evaluateHostPollution, runC10 } from './checks/c10-host-pollution.mjs';
import { runReleaseDocs } from './checks/release-docs.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..', '..');
const GATE_PREFIX = 'agent-lark-ui-gate-';
const SINGLE_STAGES = [
  'static',
  'unit-tests',
  'c1',
  'c2',
  'c3',
  'c4',
  'c5',
  'c6',
  'c7',
  'c8',
  'c9',
  'c10',
  'release-docs',
];
const STAGE_ORDER = [
  'static',
  'unit-tests',
  'c1',
  'c2',
  'c3',
  'c4',
  'c5',
  'c6',
  'c7',
  'c8',
  'c9',
  'c10',
  'release-docs',
];
const VALID_STAGES = new Set([...SINGLE_STAGES, 'all-offline', 'all']);
const CODEX_MODES = new Set(['auto', 'required', 'skip']);
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const HEX40_RE = /^[0-9a-fA-F]{40}$/;

const USAGE = `Usage: node scripts/release-gate/run-gate.mjs --stage <stage> [--stage <stage> ...] [options]

Release gate runner for agent-lark-ui v1 release evidence. Runs offline checks
in isolated sandboxes and emits a versioned deterministic report.

Stages (--stage is repeatable):
  static         check:tarball, check:version, check:links, check:docs-onboarding, check:leaks, check:arch
  unit-tests     npm test in an isolated sandbox
  c1             tarball hygiene guard (pack + manifest + content)
  c2             version consistency guard (static + runtime)
  c3             docs link guard + user docs onboarding guard
  c4             clean /tmp tarball install E2E (offline + network-blocked under all-offline or --offline; live registry under c4/all)
  c5             network-blocked installed offline smoke
  c6             CLI doctor/init/setup onboarding E2E
  c7             installed MCP stdio E2E (sessions A/B)
  c8             isolated CODEX_HOME Codex CLI MCP smoke
  c9             owner sign-off evidence and immutable tarball check
  c10            zero host pollution self-test (synthetic fixture roots)
  release-docs   CHANGELOG, release notes, release process, Wave 3.6 scope
  all-offline    static + unit-tests + offline c4 + c1-c3 + c5-c8 + c9 pending + c10 wrapper (one snapshot)
  all            static + unit-tests + live-registry c4 + c1-c3 + c5-c10 + release-docs (c9 checked as evidence)

Options:
  --stage <id>                 Stage to run (repeatable; comma-separated accepted)
  --offline                    Force offline, network-blocked c4 install (conflicts with --stage all)
  --json                       Print the report as one JSON line
  --report <path>              Also write the report JSON to <path>
  --keep                       Keep sandboxes and report their basenames
  --codex-mode <mode>          auto | required | skip (default: GATE_CODEX_MODE or auto)
  --final                      Final mode: no pending markers/evidence allowed
  --check-evidence             Run C9 fresh-pack/evidence checks
  --expect-tarball-sha256 <h>  Expected 64-hex tarball SHA-256 for C9
  --expect-source-commit <h>   Expected 40-hex H1 source commit for C9
  --root <dir>                 Repository root (default: repository root)
  --help                       Show this help

Exit codes: 0 = all requested stages pass (explicit C8 auto skip and non-final
C9 MANUAL_PENDING allowed), 1 = failure including ENV_INVALIDATED, 2 = usage.
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const options = {
    stages: [],
    offline: false,
    json: false,
    report: null,
    keep: false,
    codexMode: null,
    final: false,
    checkEvidence: false,
    expectTarballSha256: null,
    expectSourceCommit: null,
    root: null,
    help: false,
  };
  const takeValue = (flag, inline, index) => {
    if (inline !== undefined) {
      if (inline === '') throw new UsageError(`${flag} requires a value`);
      return { value: inline, next: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} requires a value`);
    return { value: next, next: index + 1 };
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let flag = arg;
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      flag = arg.slice(0, arg.indexOf('='));
      inline = arg.slice(arg.indexOf('=') + 1);
    }
    if (flag === '--help' || flag === '-h') {
      options.help = true;
    } else if (flag === '--offline') {
      if (inline !== undefined) throw new UsageError('--offline does not take a value');
      options.offline = true;
    } else if (flag === '--json') {
      if (inline !== undefined) throw new UsageError('--json does not take a value');
      options.json = true;
    } else if (flag === '--keep') {
      if (inline !== undefined) throw new UsageError('--keep does not take a value');
      options.keep = true;
    } else if (flag === '--final') {
      if (inline !== undefined) throw new UsageError('--final does not take a value');
      options.final = true;
    } else if (flag === '--check-evidence') {
      if (inline !== undefined) throw new UsageError('--check-evidence does not take a value');
      options.checkEvidence = true;
    } else if (flag === '--stage') {
      const { value, next } = takeValue(flag, inline, index);
      index = next;
      for (const part of value.split(',')) {
        const stage = part.trim();
        if (!stage) throw new UsageError('--stage requires a non-empty stage id');
        if (!VALID_STAGES.has(stage)) throw new UsageError(`unknown stage: ${stage}`);
        if (!options.stages.includes(stage)) options.stages.push(stage);
      }
    } else if (flag === '--report') {
      const { value, next } = takeValue(flag, inline, index);
      index = next;
      options.report = value;
    } else if (flag === '--codex-mode') {
      const { value, next } = takeValue(flag, inline, index);
      index = next;
      if (!CODEX_MODES.has(value)) throw new UsageError(`invalid --codex-mode: ${value}`);
      options.codexMode = value;
    } else if (flag === '--expect-tarball-sha256') {
      const { value, next } = takeValue(flag, inline, index);
      index = next;
      if (!HEX64_RE.test(value)) throw new UsageError('--expect-tarball-sha256 must be 64 hex characters');
      options.expectTarballSha256 = value.toLowerCase();
    } else if (flag === '--expect-source-commit') {
      const { value, next } = takeValue(flag, inline, index);
      index = next;
      if (!HEX40_RE.test(value)) throw new UsageError('--expect-source-commit must be 40 hex characters');
      options.expectSourceCommit = value.toLowerCase();
    } else if (flag === '--root') {
      const { value, next } = takeValue(flag, inline, index);
      index = next;
      options.root = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (options.help) return options;
  if (options.stages.length === 0) throw new UsageError('at least one --stage is required');
  if (options.offline && options.stages.includes('all')) {
    throw new UsageError('--offline cannot be combined with --stage all');
  }
  return options;
}

function resolveCodexMode(cliValue) {
  const raw = cliValue ?? process.env.GATE_CODEX_MODE ?? 'auto';
  return CODEX_MODES.has(raw) ? raw : 'auto';
}

function expandStages(requested) {
  const selected = new Set();
  let all = false;
  let allOffline = false;
  for (const stage of requested) {
    if (stage === 'all') {
      all = true;
      allOffline = true;
      selected.add('static');
      selected.add('unit-tests');
      for (let index = 1; index <= 10; index += 1) selected.add(`c${index}`);
      selected.add('release-docs');
    } else if (stage === 'all-offline') {
      allOffline = true;
      selected.add('static');
      selected.add('unit-tests');
      for (let index = 1; index <= 10; index += 1) selected.add(`c${index}`);
    } else {
      selected.add(stage);
    }
  }
  return {
    stages: STAGE_ORDER.filter((stage) => selected.has(stage)),
    all,
    allOffline,
  };
}

function readVersion(repoRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

async function gitOutput(repoRoot, args, timeoutMs = 30000) {
  try {
    const res = await runCommand({
      command: 'git',
      args,
      cwd: repoRoot,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      timeoutMs,
    });
    return { ok: res.code === 0, out: res.stdout.trim(), code: res.code, stderr: res.stderr.trim() };
  } catch (error) {
    return { ok: false, out: '', code: null, stderr: String(error?.message ?? error) };
  }
}

function listGateTmpEntries() {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith(GATE_PREFIX))
      .sort();
  } catch {
    return [];
  }
}

function collapse(text, limit = 240) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= limit) return redact(flat);
  return redact(`${flat.slice(0, limit - 1)}…`);
}

function extractCode(text, fallback) {
  const raw = String(text ?? '');
  const matches = raw.match(/\b(?:MF|PACK|TARBALL|CONTENT|VERSION|DOCS|R\d+|LINK|WAVE)[A-Z0-9_]*_[A-Z0-9_]+\b/g);
  if (matches && matches.length > 0) return matches[0];
  return fallback;
}

function collectParentSecrets() {
  const secrets = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || value.length < 6) continue;
    if (/(SECRET|TOKEN|APP_ID|CHAT_ID|WEBHOOK|PASSWORD|CREDENTIAL)/i.test(key)) {
      secrets.push(value);
    }
  }
  return secrets;
}

function parseJsonOutput(stdout) {
  try {
    return JSON.parse(String(stdout ?? ''));
  } catch {
    return null;
  }
}

async function runGuardStage({ id, title, commands, repoRoot, protectedRoots: roots, keep }) {
  const sandbox = createSandbox({ prefix: `${GATE_PREFIX}stage-`, keep });
  const checks = [];
  const failures = [];
  let envLeak = null;
  let blockedAccesses = 0;
  try {
    const env = sandboxEnv(sandbox, { network: false, protectedRoots: roots });
    try {
      assertIsolatedEnv(env, { sandbox, protectedRoots: roots });
    } catch (error) {
      envLeak = String(error?.message ?? error);
      failures.push({ code: 'C10_ENV_LEAK', stage: id, message: collapse(envLeak) });
      checks.push({ name: 'env_isolated', status: 'FAIL', detail: collapse(envLeak) });
      return {
        id,
        title,
        status: 'FAIL',
        code: 'C10_ENV_LEAK',
        checks,
        failures,
        blockedAccesses: 0,
        envLeak,
      };
    }
    for (const item of commands) {
      const res = await runCommand({
        command: item.command,
        args: item.args,
        cwd: repoRoot,
        env,
        timeoutMs: item.timeoutMs ?? 180000,
      });
      const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
      let parsed = null;
      let parsedFindings = null;
      let jsonValid = !item.json;
      if (item.json) {
        parsed = parseJsonOutput(res.stdout);
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          typeof parsed.ok === 'boolean' &&
          Array.isArray(parsed.findings)
        ) {
          try {
            const candidateFindings = item.findingsFrom(parsed);
            if (Array.isArray(candidateFindings)) {
              parsedFindings = candidateFindings;
              jsonValid = true;
            }
          } catch {
            jsonValid = false;
          }
        }
      }
      let ok = res.code === 0 && jsonValid;
      if (jsonValid && parsed && parsed.ok === false) ok = false;
      if (jsonValid && ok && Array.isArray(parsedFindings) && parsedFindings.length > 0) ok = false;
      if (ok) {
        const lastLine = String(res.stdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .pop();
        const detail = item.passDetail ? item.passDetail(parsed) : collapse(lastLine ?? 'ok');
        checks.push({ name: item.name, status: 'PASS', detail });
        continue;
      }
      const findings = jsonValid && Array.isArray(parsedFindings) ? parsedFindings : null;
      let added = 0;
      if (Array.isArray(findings)) {
        for (const finding of findings) {
          const code = String(finding?.code ?? finding?.rule ?? item.fallbackCode);
          const file = finding?.path ?? finding?.file ?? '';
          const message = collapse(`${file ? `${file}: ` : ''}${finding?.message ?? JSON.stringify(finding)}`);
          failures.push({ code, stage: id, message });
          added += 1;
        }
      }
      if (added === 0 && item.json && !jsonValid) {
        const code = item.fallbackCode ?? extractCode(combined, `${id.toUpperCase()}_FAILED`);
        const message = collapse(
          `invalid or missing JSON output from ${item.name} (expected object with boolean ok and findings array); exit ${res.code}`,
        );
        failures.push({ code, stage: id, message });
        added += 1;
      }
      if (added === 0) {
        const code = item.fallbackCode ?? extractCode(combined, `${id.toUpperCase()}_FAILED`);
        const excerpt = collapse(
          String(res.stderr ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(-2)
            .join(' | ') ||
            String(res.stdout ?? '')
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(-2)
              .join(' | ') ||
            `exit ${res.code}`,
        );
        failures.push({ code, stage: id, message: excerpt });
      }
      checks.push({
        name: item.name,
        status: 'FAIL',
        detail: collapse(
          `${failures[failures.length - 1]?.code ?? item.fallbackCode}: ${failures[failures.length - 1]?.message ?? ''}`,
        ),
      });
    }
  } catch (error) {
    const code = error?.code === 'GATE_ENV_LEAK' ? 'C10_ENV_LEAK' : `${id.toUpperCase()}_FAILED`;
    if (error?.code === 'GATE_ENV_LEAK') envLeak = String(error?.message ?? error);
    failures.push({ code, stage: id, message: collapse(String(error?.message ?? error)) });
    checks.push({ name: `${id}_stage`, status: 'FAIL', detail: collapse(String(error?.message ?? error)) });
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (!keep) sandbox.cleanup();
  }
  return {
    id,
    title,
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    code: failures.length === 0 ? null : failures[0].code,
    checks,
    failures,
    blockedAccesses,
    envLeak,
  };
}

function guardCommand(repoRoot, scriptRel, guardArgs, itemOptions) {
  return {
    name: itemOptions.name,
    command: process.execPath,
    args: [path.join(repoRoot, 'scripts', scriptRel), ...guardArgs],
    json: true,
    findingsFrom: itemOptions.findingsFrom,
    passDetail: itemOptions.passDetail,
    fallbackCode: itemOptions.fallbackCode,
    timeoutMs: itemOptions.timeoutMs ?? 180000,
  };
}

async function runStaticStage({ repoRoot, protectedRoots: roots, keep }) {
  const sandbox = createSandbox({ prefix: `${GATE_PREFIX}static-`, keep });
  const checks = [];
  const failures = [];
  let envLeak = null;
  let blockedAccesses = 0;
  const scripts = [
    'check:tarball',
    'check:version',
    'check:links',
    'check:docs-onboarding',
    'check:leaks',
    'check:arch',
  ];
  try {
    const env = sandboxEnv(sandbox, { network: false, protectedRoots: roots });
    try {
      assertIsolatedEnv(env, { sandbox, protectedRoots: roots });
    } catch (error) {
      envLeak = String(error?.message ?? error);
      failures.push({ code: 'C10_ENV_LEAK', stage: 'static', message: collapse(envLeak) });
      return {
        id: 'static',
        title: 'Static documentation and metadata guards',
        status: 'FAIL',
        code: 'C10_ENV_LEAK',
        checks: [{ name: 'env_isolated', status: 'FAIL', detail: collapse(envLeak) }],
        failures,
        blockedAccesses: 0,
        envLeak,
      };
    }
    const npmBin = which('npm', process.env) ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm');
    for (const script of scripts) {
      let res;
      try {
        res = await runCommand({
          command: npmBin,
          args: ['run', script],
          cwd: repoRoot,
          env,
          timeoutMs: 180000,
        });
      } catch (error) {
        res = { code: null, stdout: '', stderr: String(error?.message ?? error) };
      }
      if (res.code === 0) {
        const lastLine = String(res.stdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .pop();
        checks.push({ name: script, status: 'PASS', detail: collapse(lastLine ?? 'ok') });
      } else {
        const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
        const code = extractCode(combined, `STATIC_${script.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_FAILED`);
        const excerpt = collapse(
          combined
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(-3)
            .join(' | ') || `exit ${res.code}`,
        );
        failures.push({ code, stage: 'static', message: `${script}: ${excerpt}` });
        checks.push({ name: script, status: 'FAIL', detail: collapse(`${code}: ${excerpt}`) });
      }
    }
  } catch (error) {
    const code = error?.code === 'GATE_ENV_LEAK' ? 'C10_ENV_LEAK' : 'STATIC_CHECK_FAILED';
    if (error?.code === 'GATE_ENV_LEAK') envLeak = String(error?.message ?? error);
    failures.push({ code, stage: 'static', message: collapse(String(error?.message ?? error)) });
    checks.push({ name: 'static_stage', status: 'FAIL', detail: collapse(String(error?.message ?? error)) });
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (!keep) sandbox.cleanup();
  }
  return {
    id: 'static',
    title: 'Static documentation, metadata, and architecture guards',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    code: failures.length === 0 ? null : failures[0].code,
    checks,
    failures,
    blockedAccesses,
    envLeak,
  };
}

const UNIT_TEST_DETAIL_MAX_LINES = 40;
const UNIT_TEST_DETAIL_MAX_CHARS = 4000;
const TEST_FOOTER_RE = /^(?:#|ℹ)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;
const TEST_COUNTER_RE = /^(?:#|ℹ)\s*(tests|pass|fail)\s+(\d+)\s*$/;
const TAP_NOT_OK_RE = /^(\s*)not ok\s+\d+(?:\s*-\s*(.*))?$/;
const TAP_PLAN_RE = /^\s*(?:TAP version \d+|\d+\.\.\d+)\s*$/;
const SPEC_FAILING_HEADER_RE = /^\s*✖\s+failing tests:\s*$/;
const SPEC_FAIL_TEST_RE = /^\s*✖\s+(?!failing tests:\s*$)(.+?)(?:\s+\([0-9.]+m?s\))?\s*$/;

function stripLeadingIndent(line, indentLen) {
  let offset = 0;
  while (offset < indentLen && offset < line.length && (line[offset] === ' ' || line[offset] === '\t')) {
    offset += 1;
  }
  return line.slice(offset).trimEnd();
}

function boundDetailLines(
  lines,
  { maxLines = UNIT_TEST_DETAIL_MAX_LINES, maxChars = UNIT_TEST_DETAIL_MAX_CHARS } = {},
) {
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  const marker = '… (truncated)';
  let truncated = false;
  let bounded = lines.map((line) => String(line ?? '').trimEnd());
  if (bounded.length > maxLines) {
    bounded = bounded.slice(0, Math.max(1, maxLines - 1));
    truncated = true;
  }
  let text = bounded.join('\n');
  const suffix = `\n${marker}`;
  if (truncated) {
    if (text.length + suffix.length > maxChars) {
      text = text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd();
    }
    return text.length > 0 ? `${text}${suffix}` : marker;
  }
  if (text.length > maxChars) {
    const sliced = text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd();
    const slicedLines = sliced.split('\n');
    const capped = slicedLines.length >= maxLines ? slicedLines.slice(0, Math.max(1, maxLines - 1)) : slicedLines;
    const prefix = capped.join('\n').trimEnd();
    return prefix.length > 0 ? `${prefix}${suffix}` : marker;
  }
  return text.length > 0 ? text : undefined;
}

function extractUnitTestFailureDiagnostics(stdout, stderr, exitCode) {
  const stdoutLines = String(stdout ?? '').split(/\r?\n/);
  const stderrLines = String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  /** @type {{ tests: string | null, pass: string | null, fail: string | null }} */
  const counters = { tests: null, pass: null, fail: null };
  /** @type {string[]} */
  const tapFailingNames = [];
  /** @type {string[]} */
  const tapBlocks = [];
  /** @type {string[]} */
  const specTreeFailingNames = [];
  /** @type {string[]} */
  const specTreeLines = [];
  let specFailingHeaderIndex = -1;

  for (let index = 0; index < stdoutLines.length; index += 1) {
    const rawLine = stdoutLines[index];
    const trimmed = rawLine.trim();
    const counterMatch = trimmed.match(TEST_COUNTER_RE);
    if (counterMatch) {
      const key = counterMatch[1];
      if (key === 'tests' || key === 'pass' || key === 'fail') {
        counters[key] = counterMatch[2];
      }
      continue;
    }

    if (SPEC_FAILING_HEADER_RE.test(rawLine)) {
      specFailingHeaderIndex = index;
      continue;
    }

    const notOkMatch = rawLine.match(TAP_NOT_OK_RE);
    if (notOkMatch) {
      const baseIndent = notOkMatch[1].length;
      const testName = (notOkMatch[2] ?? '').trim();
      if (testName && !tapFailingNames.includes(testName)) {
        tapFailingNames.push(testName);
      }
      tapBlocks.push(stripLeadingIndent(rawLine, baseIndent));

      if (index + 1 < stdoutLines.length && /^\s*---\s*$/.test(stdoutLines[index + 1])) {
        index += 1;
        tapBlocks.push(stripLeadingIndent(stdoutLines[index], baseIndent));
        while (index + 1 < stdoutLines.length) {
          index += 1;
          const yamlLine = stdoutLines[index];
          tapBlocks.push(stripLeadingIndent(yamlLine, baseIndent));
          if (/^\s*\.\.\.\s*$/.test(yamlLine)) break;
        }
      }
      continue;
    }

    if (specFailingHeaderIndex === -1) {
      const specTreeMatch = rawLine.match(SPEC_FAIL_TEST_RE);
      if (specTreeMatch) {
        const testName = specTreeMatch[1].trim();
        if (testName && !specTreeFailingNames.includes(testName)) {
          specTreeFailingNames.push(testName);
        }
        specTreeLines.push(rawLine.trimEnd());
      }
    }
  }

  /** @type {string[]} */
  const specFailingNames = [];
  /** @type {string[]} */
  const specBlocks = [];
  if (specFailingHeaderIndex !== -1) {
    let start = specFailingHeaderIndex + 1;
    let end = stdoutLines.length - 1;
    while (start <= end && stdoutLines[start].trim().length === 0) start += 1;
    while (end >= start && stdoutLines[end].trim().length === 0) end -= 1;
    for (let index = start; index <= end; index += 1) {
      const line = stdoutLines[index].trimEnd();
      specBlocks.push(line);
      const specMatch = line.match(SPEC_FAIL_TEST_RE);
      if (specMatch) {
        const testName = specMatch[1].trim();
        if (testName && !specFailingNames.includes(testName)) {
          specFailingNames.push(testName);
        }
      }
    }
  }

  const counterParts = [];
  if (counters.tests !== null) counterParts.push(`# tests ${counters.tests}`);
  if (counters.pass !== null) counterParts.push(`# pass ${counters.pass}`);
  if (counters.fail !== null) counterParts.push(`# fail ${counters.fail}`);

  const hasTapFailure = tapBlocks.length > 0;
  const hasSpecFailure = specBlocks.length > 0 || specTreeLines.length > 0;
  const hasStructuredFailure = hasTapFailure || hasSpecFailure || (counters.fail !== null && Number(counters.fail) > 0);
  const failingNames = hasTapFailure
    ? tapFailingNames
    : specFailingNames.length > 0
      ? specFailingNames
      : specTreeFailingNames;
  const failureBlocks = hasTapFailure ? tapBlocks : specBlocks.length > 0 ? specBlocks : specTreeLines;

  const nonFooterStdoutLines = stdoutLines
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !TEST_FOOTER_RE.test(trimmed) && !TAP_PLAN_RE.test(trimmed);
    });

  let summaryText = '';
  if (hasStructuredFailure) {
    const failPrefix = counters.fail !== null ? `# fail ${counters.fail}` : hasTapFailure ? 'not ok' : 'failing tests';
    summaryText = failingNames.length > 0 ? `${failPrefix}: ${failingNames.join(', ')}` : failPrefix;
  } else if (stderrLines.length > 0) {
    summaryText = stderrLines
      .map((line) => line.trim())
      .slice(-4)
      .join(' | ');
  } else if (nonFooterStdoutLines.length > 0) {
    summaryText = nonFooterStdoutLines
      .map((line) => line.trim())
      .slice(-4)
      .join(' | ');
  } else {
    summaryText = `exit ${exitCode}`;
  }

  /** @type {string[]} */
  const detailLines = [];
  if (hasStructuredFailure) {
    if (counterParts.length > 0) detailLines.push(counterParts.join(' | '));
    detailLines.push(...failureBlocks);
    if (stderrLines.length > 0) {
      detailLines.push('stderr:');
      detailLines.push(...stderrLines);
    }
  } else if (stderrLines.length > 0) {
    detailLines.push(...stderrLines);
  } else if (nonFooterStdoutLines.length > 0) {
    detailLines.push(...nonFooterStdoutLines);
  }

  return {
    summary: collapse(summaryText),
    detail: boundDetailLines(detailLines),
  };
}

async function runUnitTestsStage({ repoRoot, keep }) {
  const sandbox = createSandbox({ prefix: `${GATE_PREFIX}unit-tests-`, keep });
  const checks = [];
  const failures = [];
  let envLeak = null;
  let blockedAccesses = 0;
  try {
    const env = sandboxEnv(sandbox, { network: false });
    try {
      assertIsolatedEnv(env, { sandbox, protectedRoots: [] });
    } catch (error) {
      envLeak = String(error?.message ?? error);
      failures.push({ code: 'C10_ENV_LEAK', stage: 'unit-tests', message: collapse(envLeak) });
      return {
        id: 'unit-tests',
        title: 'Unit and regression test suite',
        status: 'FAIL',
        code: 'C10_ENV_LEAK',
        checks: [{ name: 'env_isolated', status: 'FAIL', detail: collapse(envLeak) }],
        failures,
        blockedAccesses: 0,
        envLeak,
      };
    }
    const npmBin = which('npm', process.env) ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm');
    let res;
    try {
      res = await runCommand({
        command: npmBin,
        args: ['test'],
        cwd: repoRoot,
        env,
        timeoutMs: 600000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      res = { code: null, stdout: '', stderr: String(error?.message ?? error) };
    }
    if (res.code === 0) {
      const summaryLines = String(res.stdout ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^(?:#|ℹ)\s*(?:tests|pass|fail)\b/.test(line));
      const detail = collapse(
        summaryLines.length > 0
          ? summaryLines.join(' ')
          : (String(res.stdout ?? '')
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .pop() ?? 'ok'),
      );
      checks.push({ name: 'npm_test', status: 'PASS', detail });
    } else {
      const code = 'UNIT_TESTS_FAILED';
      const diagnostics = extractUnitTestFailureDiagnostics(res.stdout, res.stderr, res.code);
      failures.push({
        code,
        stage: 'unit-tests',
        message: `npm test: ${diagnostics.summary}`,
        ...(diagnostics.detail !== undefined ? { detail: diagnostics.detail } : {}),
      });
      checks.push({ name: 'npm_test', status: 'FAIL', detail: collapse(`${code}: ${diagnostics.summary}`) });
    }
  } catch (error) {
    const code = error?.code === 'GATE_ENV_LEAK' ? 'C10_ENV_LEAK' : 'UNIT_TESTS_FAILED';
    if (error?.code === 'GATE_ENV_LEAK') envLeak = String(error?.message ?? error);
    failures.push({ code, stage: 'unit-tests', message: collapse(String(error?.message ?? error)) });
    checks.push({ name: 'unit_tests_stage', status: 'FAIL', detail: collapse(String(error?.message ?? error)) });
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (!keep) sandbox.cleanup();
  }
  return {
    id: 'unit-tests',
    title: 'Unit and regression test suite',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    code: failures.length === 0 ? null : failures[0].code,
    checks,
    failures,
    blockedAccesses,
    envLeak,
  };
}

function makeStageResult(id, title, result, durationMs) {
  return createStage({
    id: result?.id ?? id,
    title: result?.title ?? title,
    status: result?.status ?? 'PASS',
    code: result?.code ?? null,
    durationMs,
    checks: result?.checks ?? [],
    failures: result?.failures ?? [],
    blockedAccesses: Number(result?.blockedAccesses ?? result?.host_pollution?.blocked_accesses ?? 0) || 0,
  });
}

function fallbackStage(id, title, error, fallbackCode) {
  const code = error?.code === 'GATE_ENV_LEAK' ? 'C10_ENV_LEAK' : fallbackCode;
  const message = collapse(String(error?.message ?? error));
  return {
    id,
    title,
    status: 'FAIL',
    code,
    checks: [{ name: `${id}_stage`, status: 'FAIL', detail: message }],
    failures: [{ code, stage: id, message }],
    blockedAccesses: 0,
    envLeak: error?.code === 'GATE_ENV_LEAK' ? String(error?.message ?? error) : null,
  };
}

function writeReportFile(report, reportPath) {
  if (!reportPath) return;
  const resolved = path.resolve(process.cwd(), reportPath);
  fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`);
}

async function emitAndExit(report, options) {
  const { json, report: reportPath, keep } = options;
  printReport(report, { json });
  try {
    writeReportFile(report, reportPath);
  } catch (error) {
    process.stderr.write(`run-gate: failed to write report: ${collapse(String(error?.message ?? error))}\n`);
    return 1;
  }
  void keep;
  return report.ok ? 0 : 1;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`run-gate: ${error.message}\nRun with --help for usage.\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const repoRoot = options.root ? path.resolve(process.cwd(), options.root) : DEFAULT_ROOT;
  try {
    const st = fs.statSync(repoRoot);
    if (!st.isDirectory()) throw new Error('not a directory');
  } catch (error) {
    process.stderr.write(`run-gate: invalid --root ${options.root}: ${error?.message ?? error}\n`);
    return 2;
  }
  const codexMode = resolveCodexMode(options.codexMode);
  const expanded = expandStages(options.stages);
  const onlyC10 = expanded.stages.length === 1 && expanded.stages[0] === 'c10';
  const wrapperActive = !onlyC10 && expanded.stages.includes('c10');
  const startedAt = new Date().toISOString();
  const version = readVersion(repoRoot);
  const head = await gitOutput(repoRoot, ['rev-parse', 'HEAD']);
  const headSha = head.ok && HEX40_RE.test(head.out) ? head.out : null;
  const report = createReport({
    version,
    headSha,
    mode: { codex: codexMode, keep: options.keep },
    startedAt,
  });
  const roots = protectedRoots({ home: os.homedir(), repoRoot, env: process.env });
  const rootPaths = roots.map((root) => root.path);
  const secrets = collectParentSecrets();
  const finalizeOptions = { secrets, home: os.homedir() };
  const tmpBefore = new Set(listGateTmpEntries());

  if (onlyC10) {
    const started = Date.now();
    let raw;
    try {
      raw = await runC10({ keep: options.keep });
    } catch (error) {
      raw = fallbackStage('c10', 'C10 zero host pollution self-test', error, 'C10_HOST_MUTATED');
    }
    const stage = makeStageResult('c10', 'C10 zero host pollution self-test', raw, Date.now() - started);
    const tmpAfter = listGateTmpEntries().filter((name) => !tmpBefore.has(name));
    const keepPaths = options.keep ? tmpAfter : undefined;
    const leaked = options.keep ? [] : tmpAfter;
    if (leaked.length > 0) {
      const message = `${leaked.length} leftover sandbox(es): ${leaked.join(', ')}`;
      stage.status = 'FAIL';
      stage.code = stage.code ?? 'C10_SANDBOX_LEAK';
      stage.checks.push({ name: 'sandbox_cleanup', status: 'FAIL', detail: message });
      stage.failures.push({ code: 'C10_SANDBOX_LEAK', stage: 'c10', message });
    }
    const base = raw?.host_pollution ?? {};
    const hostPollution = {
      before_digest: base.before_digest ?? null,
      after_digest: base.after_digest ?? null,
      mutated_roots: Array.isArray(base.mutated_roots) ? base.mutated_roots : [],
      blocked_accesses: Number(base.blocked_accesses ?? 0),
      invalidation: base.invalidation ?? 'none',
      quiescent_prerequisite_met: base.quiescent_prerequisite_met !== false,
      ...(keepPaths !== undefined ? { keep_paths: keepPaths } : {}),
    };
    const finished = finalizeReport(report, {
      stages: [stage],
      failures: [],
      hostPollution,
      finishedAt: new Date().toISOString(),
      options: finalizeOptions,
    });
    return emitAndExit(finished, options);
  }

  // Real host snapshot wrapper.
  let before = null;
  let after = null;
  let snapshotError = null;
  try {
    before = takeSnapshot(roots);
  } catch (error) {
    snapshotError =
      error?.code === 'C10_SNAPSHOT_INCOMPLETE'
        ? String(error?.message ?? error)
        : `snapshot failed: ${error?.message ?? error}`;
    before = error?.snapshot ?? null;
  }
  const statusBeforeRaw = await gitOutput(repoRoot, ['status', '--porcelain']);
  const statusBefore = statusBeforeRaw.ok ? statusBeforeRaw.out : '';
  const worktreeDirtyAtStart = !statusBeforeRaw.ok || statusBefore.trim() !== '';

  if (wrapperActive && worktreeDirtyAtStart) {
    const evalResult = evaluateHostPollution({
      before,
      after: before,
      blockedAccesses: 0,
      sandboxLeaks: [],
      worktreeDirty: true,
      envLeak: null,
      snapshotError: null,
      quiescentPrerequisiteMet: true,
    });
    const stage = makeStageResult('c10', 'C10 zero host pollution', evalResult, 0);
    const hostPollution = {
      ...evalResult.host_pollution,
      ...(options.keep ? { keep_paths: [] } : {}),
    };
    const finished = finalizeReport(report, {
      stages: [stage],
      failures: [],
      hostPollution,
      finishedAt: new Date().toISOString(),
      options: finalizeOptions,
    });
    return emitAndExit(finished, options);
  }

  const stageMap = new Map();
  let c4Raw = null;
  let c10SelfTest = null;
  let blockedAccesses = 0;
  let envLeak = null;

  const record = async (id, title, fn) => {
    const started = Date.now();
    let raw;
    try {
      raw = await fn();
    } catch (error) {
      raw = fallbackStage(id, title, error, `${id.toUpperCase()}_FAILED`);
    }
    const durationMs = Date.now() - started;
    const stage = makeStageResult(id, title, raw, durationMs);
    stageMap.set(id, stage);
    blockedAccesses += Number(raw?.blockedAccesses ?? 0) || 0;
    if (!envLeak && raw?.envLeak) envLeak = raw.envLeak;
    return raw;
  };

  const stageTitles = {
    static: 'Static documentation, metadata, and architecture guards',
    'unit-tests': 'Unit and regression test suite',
    c1: 'C1 tarball hygiene guard',
    c2: 'C2 version consistency guard',
    c3: 'C3 docs link and onboarding guards',
    c4: 'C4 clean tarball install E2E',
    c5: 'C5 offline tarball smoke',
    c6: 'C6 CLI onboarding E2E',
    c7: 'C7 MCP stdio E2E',
    c8: 'C8 isolated CODEX_HOME Codex CLI MCP smoke',
    c9: 'C9 owner sign-off evidence and immutable tarball',
    c10: 'C10 zero host pollution',
    'release-docs': 'release documentation and scope checks',
  };

  try {
    for (const id of expanded.stages) {
      if (id === 'static') {
        await record('static', stageTitles.static, () =>
          runStaticStage({ repoRoot, protectedRoots: rootPaths, keep: options.keep }),
        );
      } else if (id === 'unit-tests') {
        await record('unit-tests', stageTitles['unit-tests'], () =>
          runUnitTestsStage({ repoRoot, keep: options.keep }),
        );
      } else if (id === 'c1') {
        await record('c1', stageTitles.c1, () =>
          runGuardStage({
            id: 'c1',
            title: stageTitles.c1,
            repoRoot,
            protectedRoots: rootPaths,
            keep: options.keep,
            commands: [
              guardCommand(repoRoot, 'tarball-hygiene-guard.mjs', ['--root', repoRoot, '--json'], {
                name: 'tarball_hygiene_guard',
                findingsFrom: (parsed) => parsed?.findings ?? [],
                passDetail: (parsed) =>
                  `rules=${parsed?.summary?.rules ?? '?'} entries=${parsed?.summary?.filesChecked ?? '?'} findings=0`,
                fallbackCode: 'C1_TARBALL_HYGIENE_FAILED',
              }),
            ],
          }),
        );
      } else if (id === 'c2') {
        await record('c2', stageTitles.c2, () =>
          runGuardStage({
            id: 'c2',
            title: stageTitles.c2,
            repoRoot,
            protectedRoots: rootPaths,
            keep: options.keep,
            commands: [
              guardCommand(repoRoot, 'version-consistency-guard.mjs', ['--root', repoRoot, '--json'], {
                name: 'version_consistency_guard',
                findingsFrom: (parsed) => parsed?.findings ?? [],
                passDetail: (parsed) =>
                  `version=${parsed?.version ?? '?'} rules=${parsed?.summary?.rules ?? '?'} findings=0`,
                fallbackCode: 'C2_VERSION_GUARD_FAILED',
              }),
            ],
          }),
        );
      } else if (id === 'c3') {
        await record('c3', stageTitles.c3, () =>
          runGuardStage({
            id: 'c3',
            title: stageTitles.c3,
            repoRoot,
            protectedRoots: rootPaths,
            keep: options.keep,
            commands: [
              guardCommand(repoRoot, 'docs-link-guard.mjs', ['--root', repoRoot, '--json'], {
                name: 'docs_link_guard',
                findingsFrom: (parsed) => parsed?.findings ?? [],
                passDetail: (parsed) =>
                  `rules=${parsed?.summary?.rules ?? '?'} files=${parsed?.summary?.filesChecked ?? '?'} findings=0`,
                fallbackCode: 'C3_DOCS_LINK_FAILED',
              }),
              guardCommand(repoRoot, 'user-docs-onboarding-guard.mjs', ['--root', repoRoot, '--json'], {
                name: 'docs_onboarding_guard',
                findingsFrom: (parsed) => parsed?.findings ?? [],
                passDetail: (parsed) =>
                  `rules=${parsed?.summary?.rules ?? '?'} files=${parsed?.summary?.filesChecked ?? '?'} findings=0`,
                fallbackCode: 'C3_DOCS_ONBOARDING_FAILED',
              }),
            ],
          }),
        );
      } else if (id === 'c4') {
        const c4Offline = Boolean(options.offline) || (expanded.allOffline && !expanded.all);
        c4Raw = await record('c4', stageTitles.c4, () =>
          runC4({ repoRoot, keep: options.keep, retain: true, offline: c4Offline, protectedRoots: rootPaths }),
        );
      } else if (id === 'c5') {
        const packageDir = c4Raw?.packageDir ?? null;
        await record('c5', stageTitles.c5, () =>
          runC5({ repoRoot, packageDir, keep: options.keep, protectedRoots: rootPaths }),
        );
      } else if (id === 'c6') {
        const packageDir = c4Raw?.packageDir ?? null;
        await record('c6', stageTitles.c6, () =>
          runC6({ repoRoot, packageDir, keep: options.keep, protectedRoots: rootPaths }),
        );
      } else if (id === 'c7') {
        const packageDir = c4Raw?.packageDir ?? null;
        await record('c7', stageTitles.c7, () =>
          runC7({ repoRoot, packageDir, keep: options.keep, protectedRoots: rootPaths }),
        );
      } else if (id === 'c8') {
        const packageDir = c4Raw?.packageDir ?? null;
        await record('c8', stageTitles.c8, () =>
          runC8({
            repoRoot,
            packageDir,
            codexMode,
            keep: options.keep,
            protectedRoots: rootPaths,
          }),
        );
      } else if (id === 'c9') {
        const effectiveCheckEvidence = options.checkEvidence || expanded.all;
        await record('c9', stageTitles.c9, () =>
          runC9({
            repoRoot,
            final: options.final,
            checkEvidence: effectiveCheckEvidence,
            expectTarballSha256: options.expectTarballSha256,
            expectSourceCommit: options.expectSourceCommit,
            keep: options.keep,
            protectedRoots: rootPaths,
          }),
        );
      } else if (id === 'release-docs') {
        await record('release-docs', stageTitles['release-docs'], () =>
          runReleaseDocs({
            repoRoot,
            final: options.final,
            keep: options.keep,
            protectedRoots: rootPaths,
          }),
        );
      } else if (id === 'c10') {
        c10SelfTest = await record('c10', stageTitles.c10, () => runC10({ keep: options.keep }));
      }
    }
  } finally {
    if (c4Raw && typeof c4Raw.cleanup === 'function' && !options.keep) {
      try {
        c4Raw.cleanup();
      } catch {}
    }
  }

  try {
    after = takeSnapshot(roots);
  } catch (error) {
    snapshotError =
      snapshotError ??
      (error?.code === 'C10_SNAPSHOT_INCOMPLETE'
        ? String(error?.message ?? error)
        : `snapshot failed: ${error?.message ?? error}`);
    after = error?.snapshot ?? null;
  }
  const statusAfterRaw = await gitOutput(repoRoot, ['status', '--porcelain']);
  const statusAfter = statusAfterRaw.ok ? statusAfterRaw.out : '';
  const worktreeDirty =
    wrapperActive && (!statusAfterRaw.ok || statusBefore.trim() !== '' || statusAfter.trim() !== statusBefore.trim());
  const tmpAfter = listGateTmpEntries().filter((name) => !tmpBefore.has(name));
  const sandboxLeaks = options.keep ? [] : tmpAfter;
  const keepPaths = options.keep ? tmpAfter : undefined;

  const evalBefore = !wrapperActive && snapshotError ? null : before;
  const evalAfter = !wrapperActive && snapshotError ? null : after;
  const evalResult = evaluateHostPollution({
    before: evalBefore,
    after: evalAfter,
    blockedAccesses,
    sandboxLeaks,
    worktreeDirty,
    envLeak,
    snapshotError: wrapperActive ? snapshotError : null,
    quiescentPrerequisiteMet: true,
  });
  const hostPollution = {
    ...evalResult.host_pollution,
    ...(keepPaths !== undefined ? { keep_paths: keepPaths } : {}),
    ...(sandboxLeaks.length > 0 ? { sandbox_leaks: sandboxLeaks } : {}),
  };

  let extraFailures = [];
  if (expanded.stages.includes('c10')) {
    const checks = [...evalResult.checks];
    const failures = [...evalResult.failures];
    let status = evalResult.status;
    let code = evalResult.code;
    if (c10SelfTest) {
      checks.push(...(c10SelfTest.checks ?? []));
      for (const failure of c10SelfTest.failures ?? []) {
        failures.push({ ...failure, stage: 'c10' });
      }
      if (c10SelfTest.status === 'FAIL') {
        status = 'FAIL';
        code = c10SelfTest.code ?? code;
      }
    }
    const combinedRaw = {
      id: 'c10',
      title: stageTitles.c10,
      status,
      code: failures.length === 0 ? null : (code ?? failures[0].code),
      checks,
      failures,
      blockedAccesses: Number(hostPollution.blocked_accesses ?? 0) || 0,
    };
    const existing = stageMap.get('c10');
    const durationMs = existing?.duration_ms ?? 0;
    stageMap.set('c10', makeStageResult('c10', stageTitles.c10, combinedRaw, durationMs));
  } else {
    extraFailures = evalResult.failures;
  }

  const stages = expanded.stages.map((id) => stageMap.get(id)).filter(Boolean);
  const finished = finalizeReport(report, {
    stages,
    failures: extraFailures,
    hostPollution,
    finishedAt: new Date().toISOString(),
    options: finalizeOptions,
  });
  return emitAndExit(finished, options);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`run-gate: ${collapse(String(error?.message ?? error))}\n`);
    process.exitCode = 1;
  });
