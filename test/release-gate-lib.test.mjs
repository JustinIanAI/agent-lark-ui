import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { redact, runCommand, which } from '../scripts/release-gate/lib/exec.mjs';
import {
  GATE_CONTROL_ENV_KEYS,
  HOST_GUARD_PATH,
  NETWORK_BLOCK_PATH,
  assertIsolatedEnv,
  createSandbox,
  isInsideOrEqual,
  readHostAccessLog,
  sandboxEnv,
} from '../scripts/release-gate/lib/sandbox.mjs';
import { diffSnapshots, protectedRoots, takeSnapshot } from '../scripts/release-gate/lib/host-snapshot.mjs';
import {
  REPORT_VERSION,
  STAGE_STATUSES,
  createReport,
  createStage,
  finalizeReport,
  printReport,
  redactSecrets,
  sanitizeText,
  sanitizeValue,
} from '../scripts/release-gate/lib/report.mjs';
import { createMcpClient } from '../scripts/release-gate/lib/mcp-client.mjs';
import {
  createStageCollector,
  deepEqual,
  listFilesRecursive,
  sortedKeys,
} from '../scripts/release-gate/lib/check-helpers.mjs';
import { evaluateHostPollution, runC10 } from '../scripts/release-gate/checks/c10-host-pollution.mjs';
import { runReleaseDocs } from '../scripts/release-gate/checks/release-docs.mjs';
import { runC9 } from '../scripts/release-gate/checks/c9-evidence.mjs';
import { runC4 } from '../scripts/release-gate/checks/c4-tarball-install.mjs';
import { installTarball, packTarball } from '../scripts/release-gate/lib/tarball.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const RUN_GATE_PATH = fileURLToPath(new URL('../scripts/release-gate/run-gate.mjs', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const HOST_PATH = ['', 'Us' + 'ers', 'example', 'project'].join('/');

let workDir;

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(workDir, `${prefix}-`));
}

before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-lib-'));
});

after(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

test('sandbox creates isolated dirs, cleans up, and keep preserves the sandbox', () => {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-lib-', keep: false });
  assert.ok(sandbox.root.startsWith(path.join(os.tmpdir(), 'agent-lark-ui-gate-lib-')));
  for (const dir of [
    sandbox.home,
    sandbox.xdgConfigHome,
    sandbox.codexHome,
    sandbox.npmCache,
    sandbox.project,
    sandbox.tmp,
    sandbox.logs,
  ]) {
    assert.equal(fs.existsSync(dir), true);
  }
  assert.equal(fs.statSync(sandbox.home).mode & 0o777, 0o700);
  const cleaned = sandbox.cleanup();
  assert.equal(cleaned.removed, true);
  assert.equal(fs.existsSync(sandbox.root), false);

  const kept = createSandbox({ prefix: 'agent-lark-ui-gate-lib-', keep: true });
  try {
    assert.equal(kept.cleanup().removed, false);
    assert.equal(fs.existsSync(kept.root), true);
  } finally {
    fs.rmSync(kept.root, { recursive: true, force: true });
  }
});

test('sandboxEnv builds a fresh isolated env and assertIsolatedEnv enforces control keys', () => {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-lib-' });
  const protectedRoot = path.join(workDir, 'protected-root');
  fs.mkdirSync(protectedRoot, { recursive: true });
  const oldSecret = process.env.LARK_APP_SECRET;
  process.env.LARK_APP_SECRET = 'parent-secret-value';
  try {
    const env = sandboxEnv(sandbox, { network: true, protectedRoots: [protectedRoot] });
    assert.equal(env.HOME, sandbox.home);
    assert.equal(env.XDG_CONFIG_HOME, sandbox.xdgConfigHome);
    assert.equal(env.CODEX_HOME, sandbox.codexHome);
    assert.equal(env.TMPDIR, sandbox.tmp);
    assert.equal(env.LARK_APP_SECRET, undefined);
    assert.equal(env.GATE_PROTECTED_ROOTS, JSON.stringify([protectedRoot]));
    assert.equal(env.GATE_HOST_ACCESS_LOG, path.join(sandbox.logs, 'host-access.log'));
    assert.equal(env.GATE_NETWORK_LOG, path.join(sandbox.logs, 'network.log'));
    assert.match(env.NODE_OPTIONS, /host-guard\.cjs/);
    assert.match(env.NODE_OPTIONS, /network-block\.cjs/);
    assert.equal(assertIsolatedEnv(env, { sandbox, protectedRoots: [protectedRoot] }), true);
    for (const key of GATE_CONTROL_ENV_KEYS) assert.equal(typeof key, 'string');

    const expectLeak = (candidate, label, roots = [protectedRoot], forbiddenValues = []) => {
      let error = null;
      try {
        assertIsolatedEnv(candidate, { sandbox, protectedRoots: roots, forbiddenValues });
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, label);
      assert.equal(error.code, 'GATE_ENV_LEAK', label);
    };
    expectLeak({ ...env, GATE_HOST_ACCESS_LOG: path.join(workDir, 'outside.log') }, 'host access log outside');
    expectLeak({ ...env, GATE_NETWORK_LOG: '/outside-network.log' }, 'network log outside');
    expectLeak({ ...env, GATE_PROTECTED_ROOTS: JSON.stringify(['relative/path']) }, 'relative protected root');
    expectLeak({ ...env, GATE_PROTECTED_ROOTS: 'not-json' }, 'malformed protected roots');
    expectLeak({ ...env, GATE_PROTECTED_ROOTS: JSON.stringify(['/other/root']) }, 'wrong protected root set');
    expectLeak({ ...env, NODE_OPTIONS: '--require /tmp/evil.cjs' }, 'arbitrary preload');
    expectLeak(
      { ...env, NODE_OPTIONS: '--require /tmp/evil/scripts/release-gate/lib/host-guard.cjs' },
      'suffix-matched preload bypass',
    );
    expectLeak(
      { ...env, NODE_OPTIONS: `--require ${HOST_GUARD_PATH} --require ${HOST_GUARD_PATH}` },
      'duplicate canonical preload',
    );
    expectLeak({ ...env, NODE_OPTIONS: '--require scripts/release-gate/lib/host-guard.cjs' }, 'relative preload');
    expectLeak(
      { ...env, NODE_OPTIONS: `--require ${path.dirname(HOST_GUARD_PATH)}/../lib/host-guard.cjs` },
      'non-canonical absolute preload',
    );
    const missingPreloads = { ...env };
    delete missingPreloads.NODE_OPTIONS;
    expectLeak(missingPreloads, 'missing preload entries');
    expectLeak(
      {
        ...env,
        NODE_OPTIONS: `--require ${NETWORK_BLOCK_PATH} --require ${HOST_GUARD_PATH}`,
      },
      'reordered preload entries',
    );
    expectLeak({ ...env, SOME_VALUE: `prefix ${protectedRoot}` }, 'non-control protected root');
    expectLeak({ ...env, SOME_SECRET: 'secret-sentinel' }, 'secret sentinel', [protectedRoot], ['secret-sentinel']);
    expectLeak({ ...env, AGENT_ENV_FILE: path.join(workDir, 'outside.env') }, 'path-like key outside');
    expectLeak({ ...env, CUSTOM_HOME: path.join(workDir, 'outside-home') }, 'path-like suffix outside');
    const noRoots = { ...env };
    delete noRoots.GATE_PROTECTED_ROOTS;
    expectLeak(noRoots, 'missing protected roots');
  } finally {
    if (oldSecret === undefined) delete process.env.LARK_APP_SECRET;
    else process.env.LARK_APP_SECRET = oldSecret;
    sandbox.cleanup();
  }
});

test('exec helpers redact, avoid shells, enforce timeouts, and resolve which', async () => {
  assert.equal(redact('a secret-sentinel b', ['secret-sentinel']), 'a <redacted> b');
  assert.equal(redact('unchanged', []), 'unchanged');
  const result = await runCommand({
    command: process.execPath,
    args: ['-e', 'console.log("out"); console.error("err"); process.exit(3)'],
    cwd: workDir,
    env: process.env,
  });
  assert.equal(result.code, 3);
  assert.equal(result.stdout.trim(), 'out');
  assert.equal(result.stderr.trim(), 'err');
  assert.equal(typeof result.durationMs, 'number');
  const marker = path.join(workDir, 'shell-injection-marker');
  const quoted = await runCommand({
    command: process.execPath,
    args: ['-e', 'console.log(process.argv[1])', `safe; touch ${marker}`],
    cwd: workDir,
    env: process.env,
  });
  assert.equal(quoted.code, 0);
  assert.match(quoted.stdout, /touch/);
  assert.equal(fs.existsSync(marker), false);
  await assert.rejects(
    runCommand({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 2000)'],
      cwd: workDir,
      env: process.env,
      timeoutMs: 80,
    }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'GATE_TIMEOUT'),
  );
  const executable = path.join(workDir, 'bin-tool');
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(executable, 0o755);
  assert.equal(which(executable), executable);
  assert.equal(which('definitely-not-a-real-binary-xyz'), null);
});

test('network blocker preload blocks fetch and network APIs and logs attempts', () => {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-lib-' });
  try {
    const env = sandboxEnv(sandbox, { network: true });
    assertIsolatedEnv(env, { sandbox, protectedRoots: [] });
    const script = [
      "const net = require('node:net');",
      'const out = [];',
      "try { net.connect(9, '127.0.0.1'); } catch (error) { out.push(error.code); }",
      "fetch('http://127.0.0.1:9').then(() => out.push('fetch-allowed')).catch((error) => out.push(error.code)).finally(() => { console.log(JSON.stringify(out)); });",
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', script], {
      env: /** @type {any} */ (env),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.status, 0, child.stderr);
    const codes = JSON.parse(child.stdout.trim());
    assert.ok(codes.includes('GATE_NETWORK_BLOCKED'));
    const logPath = env.GATE_NETWORK_LOG;
    assert.equal(fs.existsSync(logPath), true);
    const entries = fs
      .readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const apis = entries.map((entry) => entry.api);
    assert.ok(apis.includes('net.connect'));
    assert.ok(apis.includes('fetch'));
    assert.equal(apis.includes('patch-failed'), false);
    assert.ok(fs.existsSync(HOST_GUARD_PATH));
    assert.ok(fs.existsSync(NETWORK_BLOCK_PATH));
  } finally {
    sandbox.cleanup();
  }
});

test('host guard preload blocks protected paths, allows sandbox paths, and logs redacted activity', () => {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-lib-' });
  const protectedRoot = path.join(workDir, 'protected-host-root');
  fs.mkdirSync(protectedRoot, { recursive: true });
  const protectedFile = path.join(protectedRoot, 'secret.txt');
  fs.writeFileSync(protectedFile, 'protected');
  const allowedFile = path.join(sandbox.project, 'allowed.txt');
  try {
    const env = sandboxEnv(sandbox, { protectedRoots: [protectedRoot] });
    assertIsolatedEnv(env, { sandbox, protectedRoots: [protectedRoot] });
    const script = [
      "const fs = require('node:fs');",
      'const [protectedFile, allowedFile] = process.argv.slice(1);',
      'const out = {};',
      'try { fs.readFileSync(protectedFile); out.blocked = false; } catch (error) { out.blocked = true; out.code = error.code; }',
      "try { fs.writeFileSync(allowedFile, 'ok'); out.allowed = fs.readFileSync(allowedFile, 'utf8'); } catch (error) { out.allowed = 'error:' + error.code; }",
      'console.log(JSON.stringify(out));',
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', script, protectedFile, allowedFile], {
      env: /** @type {any} */ (env),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.status, 0, child.stderr);
    const payload = JSON.parse(child.stdout.trim());
    assert.equal(payload.blocked, true);
    assert.equal(payload.code, 'GATE_HOST_ACCESS_BLOCKED');
    assert.equal(payload.allowed, 'ok');
    const entries = readHostAccessLog(sandbox);
    assert.ok(entries.length >= 1);
    for (const entry of entries) {
      assert.equal(typeof entry.api, 'string');
      assert.equal(typeof entry.path, 'string');
      assert.equal(typeof entry.ts, 'number');
    }
    assert.ok(entries.some((entry) => entry.api === 'fs.readFileSync'));
  } finally {
    sandbox.cleanup();
  }
});

test('host guard rejects extglob syntax before invoking original glob implementations', () => {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-lib-' });
  const protectedRoot = path.join(workDir, 'protected-extglob-root');
  fs.mkdirSync(protectedRoot, { recursive: true });
  try {
    const env = sandboxEnv(sandbox, { protectedRoots: [protectedRoot] });
    delete env.NODE_OPTIONS;
    const script = [
      "const fs = require('node:fs');",
      "const fsp = require('node:fs/promises');",
      'const [guardPath, allowedDir] = process.argv.slice(1);',
      'let originalCalls = 0;',
      'const origGlobSync = fs.globSync;',
      "if (typeof origGlobSync === 'function') {",
      '  fs.globSync = function countedGlobSync(...args) { originalCalls += 1; return origGlobSync.apply(fs, args); };',
      '}',
      'const origPromiseGlob = fsp.glob;',
      "if (typeof origPromiseGlob === 'function') {",
      '  fsp.glob = function countedPromiseGlob(...args) { originalCalls += 1; return origPromiseGlob.apply(fsp, args); };',
      '}',
      'require(guardPath);',
      "const patterns = ['@(a|b).txt', '+(a).txt', '?(a).txt', '*(a).txt', '!(a).txt', '(a).txt', 'a).txt', 'a|b.txt', '{@(a),b}.txt'];",
      'const results = [];',
      'for (const pattern of patterns) {',
      '  try { fs.globSync(pattern, { cwd: allowedDir }); results.push({ pattern, blocked: false }); }',
      "  catch (error) { results.push({ pattern, blocked: Boolean(error && error.code === 'GATE_HOST_ACCESS_BLOCKED'), code: error && error.code }); }",
      '}',
      '(async () => {',
      "  if (typeof fsp.glob === 'function') {",
      '    let yielded = false;',
      '    try {',
      "      for await (const entry of fsp.glob('@(a|b).txt', { cwd: allowedDir })) { yielded = true; break; }",
      "      results.push({ pattern: 'promises:@(a|b).txt', blocked: !yielded, code: yielded ? 'YIELDED' : 'EMPTY' });",
      "    } catch (error) { results.push({ pattern: 'promises:@(a|b).txt', blocked: Boolean(error && error.code === 'GATE_HOST_ACCESS_BLOCKED'), code: error && error.code }); }",
      '  }',
      '  console.log(JSON.stringify({ originalCalls, results }));',
      '})();',
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', script, HOST_GUARD_PATH, sandbox.project], {
      env: /** @type {any} */ (env),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.status, 0, child.stderr);
    const payload = JSON.parse(child.stdout.trim());
    assert.equal(payload.originalCalls, 0, JSON.stringify(payload.results));
    assert.ok(payload.results.length >= 9);
    for (const result of payload.results) {
      assert.equal(result.blocked, true, JSON.stringify(result));
      assert.equal(result.code, 'GATE_HOST_ACCESS_BLOCKED', JSON.stringify(result));
    }
    assert.ok(readHostAccessLog(sandbox).length >= payload.results.length);
  } finally {
    sandbox.cleanup();
  }
});

function createGitRepo(prefix) {
  const repo = tempDir(prefix);
  const runGit = (args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
  };
  runGit(['init', '-q']);
  runGit(['config', 'user.email', 'gate-test@example.invalid']);
  runGit(['config', 'user.name', 'Gate Test']);
  const commitAll = (message) => {
    runGit(['add', '-A']);
    runGit(['commit', '-q', '-m', message]);
    return runGit(['rev-parse', 'HEAD']);
  };
  return { repo, runGit, commitAll };
}

function signoffNotes(commit, sha) {
  return [
    '# agent-lark-ui v1.0.0 Release Notes',
    '',
    'Release date: 2026-12-21',
    '',
    '<!-- C9-SIGNOFF:START -->',
    `- Tarball SHA-256: \`${sha}\``,
    `- Tarball source commit: \`${commit}\``,
    '- Sign-off date (UTC): `2026-12-21`',
    '- Operator role: `owner`',
    '- Checkpoint 1 (Card 2.0 live delivery): PASS',
    '- Checkpoint 2 (Interactive callback zero 200672): PASS',
    '- Checkpoint 3 (Wave 3.5 pr-review fidelity and store readback): PASS',
    '- Checkpoint 4 (Busy-period Pull drain zero loss, N=1): PASS',
    '- Checkpoint 4 accounting: bridge_dispatched_unique_count=1, manual_cli_claimed_count=0, manual_mcp_claimed_count=0, acked_count=1, dead_letter=0, final_peek_total_batches=0',
    '- Sanitization confirmation: owner confirmed sanitized',
    '<!-- C9-SIGNOFF:END -->',
    '',
  ].join('\n');
}

test('C9 delta scope passes for docs-only H2 and fails closed for out-of-scope or missing H1', async () => {
  const { repo, commitAll } = createGitRepo('c9-delta');
  const sha = 'a'.repeat(64);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'agent-lark-ui', version: VERSION }));
  fs.mkdirSync(path.join(repo, 'docs', 'releases'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'releases', `v${VERSION}.md`), '# Pending\n');
  const h1 = commitAll('H1');
  fs.writeFileSync(path.join(repo, 'docs', 'releases', `v${VERSION}.md`), signoffNotes(h1, sha));
  commitAll('H2 docs-only');
  const pass = await runC9({ repoRoot: repo });
  assert.equal(pass.status, 'PASS', JSON.stringify(pass.failures));
  assert.ok(pass.checks.some((check) => check.name === 'delta_scope' && check.status === 'PASS'));

  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'extra.mjs'), 'export const changed = true;\n');
  commitAll('H3 out of scope');
  const outOfScope = await runC9({ repoRoot: repo });
  assert.equal(outOfScope.status, 'FAIL');
  assert.ok(outOfScope.failures.some((failure) => failure.code === 'C9_DELTA_SCOPE_INVALID'));
  assert.ok(outOfScope.checks.some((check) => check.name === 'delta_scope' && check.status === 'FAIL'));

  const missing = createGitRepo('c9-missing-h1');
  fs.writeFileSync(
    path.join(missing.repo, 'package.json'),
    JSON.stringify({ name: 'agent-lark-ui', version: VERSION }),
  );
  fs.mkdirSync(path.join(missing.repo, 'docs', 'releases'), { recursive: true });
  fs.writeFileSync(path.join(missing.repo, 'docs', 'releases', `v${VERSION}.md`), signoffNotes('f'.repeat(40), sha));
  missing.commitAll('only commit with missing H1');
  const missingResult = await runC9({ repoRoot: missing.repo });
  assert.equal(missingResult.status, 'FAIL');
  assert.ok(missingResult.failures.some((failure) => failure.code === 'C9_COMMIT_MISMATCH'));
  assert.ok(missingResult.checks.some((check) => check.name === 'delta_scope' && check.status === 'FAIL'));
});

test('C9 skips post-release branch checks while preserving sanitization, explicit overrides, and strict RC validation', async () => {
  const pendingNotes = [
    `# agent-lark-ui v${VERSION} Release Notes`,
    '',
    '<!-- C9-SIGNOFF:START -->',
    `- Tarball SHA-256: \`${'a'.repeat(64)}\``,
    '- Tarball source commit: `PENDING`',
    '- Sign-off date (UTC): `PENDING`',
    '- Operator role: `owner`',
    '<!-- C9-SIGNOFF:END -->',
    '',
  ].join('\n');

  // 1. Untagged release candidate still fails closed in --final mode even with non-notes commits.
  const untagged = createGitRepo('c9-untagged-rc');
  fs.writeFileSync(
    path.join(untagged.repo, 'package.json'),
    JSON.stringify({ name: 'agent-lark-ui', version: VERSION }),
  );
  fs.mkdirSync(path.join(untagged.repo, 'docs', 'releases'), { recursive: true });
  fs.writeFileSync(path.join(untagged.repo, 'docs', 'releases', `v${VERSION}.md`), pendingNotes);
  untagged.commitAll('initial rc');
  fs.mkdirSync(path.join(untagged.repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(untagged.repo, 'src', 'feature.mjs'), 'export const rc = true;\n');
  untagged.commitAll('rc change');
  const untaggedResult = await runC9({ repoRoot: untagged.repo, final: true, checkEvidence: true });
  assert.equal(untaggedResult.status, 'FAIL');
  assert.equal(untaggedResult.code, 'C9_EVIDENCE_PENDING');
  assert.ok(untaggedResult.failures.some((failure) => failure.code === 'C9_EVIDENCE_PENDING'));
  const untaggedEvidenceCheck = untaggedResult.checks.find((check) => check.name === 'evidence_block');
  assert.ok(untaggedEvidenceCheck, JSON.stringify(untaggedResult.checks));
  assert.doesNotMatch(untaggedEvidenceCheck.detail, /shallow/i);

  // 2. Tagged release: HEAD on tag and docs-only post-tag commits still run strict checks.
  const tagged = createGitRepo('c9-post-release');
  fs.writeFileSync(path.join(tagged.repo, 'package.json'), JSON.stringify({ name: 'agent-lark-ui', version: VERSION }));
  fs.mkdirSync(path.join(tagged.repo, 'docs', 'releases'), { recursive: true });
  fs.writeFileSync(path.join(tagged.repo, 'docs', 'releases', `v${VERSION}.md`), pendingNotes);
  const tagCommit = tagged.commitAll(`release v${VERSION}`);
  tagged.runGit(['tag', '-a', `v${VERSION}`, '-m', `Release v${VERSION}`]);

  const onTagResult = await runC9({ repoRoot: tagged.repo, final: true });
  assert.equal(onTagResult.status, 'FAIL');
  assert.equal(onTagResult.code, 'C9_EVIDENCE_PENDING');

  fs.writeFileSync(path.join(tagged.repo, 'docs', 'releases', `v${VERSION}.md`), `${pendingNotes}\nExtra note\n`);
  tagged.commitAll('docs-only post-tag');
  const docsOnlyResult = await runC9({ repoRoot: tagged.repo, final: true });
  assert.equal(docsOnlyResult.status, 'FAIL');
  assert.equal(docsOnlyResult.code, 'C9_EVIDENCE_PENDING');

  // 3. Non-release-notes post-release commit triggers SKIP with post_release_branch detail.
  fs.mkdirSync(path.join(tagged.repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tagged.repo, 'src', 'post-release.mjs'), 'export const shipped = true;\n');
  tagged.commitAll('post-release feature');
  const skipResult = await runC9({ repoRoot: tagged.repo, final: true, checkEvidence: true });
  assert.equal(skipResult.status, 'SKIP', JSON.stringify(skipResult.failures));
  assert.deepEqual(skipResult.failures, []);
  const postBranchCheck = skipResult.checks.find((check) => check.name === 'post_release_branch');
  assert.ok(postBranchCheck, JSON.stringify(skipResult.checks));
  assert.equal(postBranchCheck.status, 'SKIP');
  assert.ok(postBranchCheck.detail.includes(tagCommit), postBranchCheck.detail);
  assert.match(postBranchCheck.detail, /\b2 commit\(s\)/);
  assert.ok(skipResult.checks.some((check) => check.name === 'sanitization' && check.status === 'PASS'));

  // 4. Explicit --expect-tarball-sha256 or --expect-source-commit bypasses SKIP and enforces strict checks.
  const expectShaResult = await runC9({
    repoRoot: tagged.repo,
    final: true,
    expectTarballSha256: 'b'.repeat(64),
  });
  assert.equal(expectShaResult.status, 'FAIL');
  assert.ok(expectShaResult.failures.some((failure) => failure.code === 'C9_EVIDENCE_PENDING'));

  const expectCommitResult = await runC9({
    repoRoot: tagged.repo,
    final: true,
    expectSourceCommit: tagCommit,
  });
  assert.equal(expectCommitResult.status, 'FAIL');
  assert.ok(expectCommitResult.failures.some((failure) => failure.code === 'C9_EVIDENCE_PENDING'));

  // 5. Shallow clone without tags fails closed with C9_EVIDENCE_PENDING and a shallow-checkout diagnostic hint.
  const shallowParent = tempDir('c9-shallow');
  const shallowRepo = path.join(shallowParent, 'clone');
  const cloneRes = spawnSync(
    'git',
    ['clone', '-q', '--depth', '1', '--no-tags', pathToFileURL(tagged.repo).href, shallowRepo],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(cloneRes.status, 0, cloneRes.stderr || cloneRes.stdout);
  const isShallowRes = spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: shallowRepo,
    encoding: 'utf8',
  });
  assert.equal(isShallowRes.status, 0, isShallowRes.stderr || isShallowRes.stdout);
  assert.equal(isShallowRes.stdout.trim(), 'true');
  const shallowResult = await runC9({ repoRoot: shallowRepo, final: true, checkEvidence: true });
  assert.equal(shallowResult.status, 'FAIL');
  assert.equal(shallowResult.code, 'C9_EVIDENCE_PENDING');
  assert.ok(shallowResult.failures.some((failure) => failure.code === 'C9_EVIDENCE_PENDING'));
  const shallowEvidenceCheck = shallowResult.checks.find((check) => check.name === 'evidence_block');
  assert.ok(shallowEvidenceCheck, JSON.stringify(shallowResult.checks));
  assert.equal(shallowEvidenceCheck.status, 'FAIL');
  assert.match(shallowEvidenceCheck.detail, /shallow git checkout detected/i);
  assert.match(shallowEvidenceCheck.detail, /fetch-depth: 0/);
  assert.match(shallowEvidenceCheck.detail, /fetch-tags: true/);

  // 6. Sanitization failure in docs/releases/v<version>.md still fails closed on post-release main.
  fs.writeFileSync(
    path.join(tagged.repo, 'docs', 'releases', `v${VERSION}.md`),
    `${pendingNotes}\nLeaked path: ${HOST_PATH}/secret\n`,
  );
  tagged.commitAll('leak in release notes');
  const sanitizeFailResult = await runC9({ repoRoot: tagged.repo, final: true });
  assert.equal(sanitizeFailResult.status, 'FAIL');
  assert.equal(sanitizeFailResult.code, 'C9_EVIDENCE_SANITIZATION');
  assert.ok(sanitizeFailResult.failures.some((failure) => failure.code === 'C9_EVIDENCE_SANITIZATION'));
  assert.ok(sanitizeFailResult.checks.some((check) => check.name === 'sanitization' && check.status === 'FAIL'));
});

test('C9 post-release sanitization permits /tmp outside C9-SIGNOFF while enforcing strict block and release-docs rules', async () => {
  const { repo, runGit, commitAll } = createGitRepo('c9-post-release-sanitization');
  const notesPath = path.join(repo, 'docs', 'releases', `v${VERSION}.md`);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'agent-lark-ui', version: VERSION }));
  fs.mkdirSync(path.join(repo, 'docs', 'releases'), { recursive: true });

  const makeNotes = ({ outside = '', inside = '' } = {}) =>
    [
      `# agent-lark-ui v${VERSION} Release Notes`,
      '',
      '## Verification',
      '',
      '```bash',
      `npm run gate:release -- --stage all-offline --codex-mode skip --report /tmp/v${VERSION}-release-gate.json`,
      '```',
      outside,
      '<!-- C9-SIGNOFF:START -->',
      '- Tarball SHA-256: `PENDING`',
      '- Tarball source commit: `PENDING`',
      '- Sign-off date (UTC): `PENDING`',
      '- Operator role: `owner`',
      inside,
      '<!-- C9-SIGNOFF:END -->',
      '',
    ]
      .filter((line) => line !== '')
      .join('\n');

  fs.writeFileSync(notesPath, makeNotes());
  commitAll(`release v${VERSION}`);
  runGit(['tag', '-a', `v${VERSION}`, '-m', `Release v${VERSION}`]);

  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'post-release.mjs'), 'export const shipped = true;\n');
  commitAll('post-release change');

  // 1. /tmp/... in ## Verification outside C9-SIGNOFF passes sanitization and returns SKIP.
  const tmpOutside = await runC9({ repoRoot: repo, final: true, checkEvidence: true });
  assert.equal(tmpOutside.status, 'SKIP', JSON.stringify(tmpOutside.failures));
  assert.equal(tmpOutside.code, 'C9_POST_RELEASE_BRANCH');
  assert.deepEqual(tmpOutside.failures, []);
  assert.ok(tmpOutside.checks.some((check) => check.name === 'sanitization' && check.status === 'PASS'));

  // 2. /tmp/... inside C9-SIGNOFF fails with C9_EVIDENCE_SANITIZATION (host_path).
  fs.writeFileSync(notesPath, makeNotes({ inside: '- Evidence file: `/tmp/c9-signoff.json`' }));
  commitAll('tmp path inside C9-SIGNOFF');
  const tmpInside = await runC9({ repoRoot: repo, final: true, checkEvidence: true });
  assert.equal(tmpInside.status, 'FAIL');
  assert.equal(tmpInside.code, 'C9_EVIDENCE_SANITIZATION');
  assert.ok(tmpInside.failures.some((failure) => failure.code === 'C9_EVIDENCE_SANITIZATION'));
  const tmpInsideSanitization = tmpInside.checks.find((check) => check.name === 'sanitization');
  assert.ok(tmpInsideSanitization, JSON.stringify(tmpInside.checks));
  assert.equal(tmpInsideSanitization.status, 'FAIL');
  assert.match(tmpInsideSanitization.detail, /\bhost_path\b/);

  // 3. Host home path or secret outside C9-SIGNOFF fails with C9_EVIDENCE_SANITIZATION.
  const aliceHomePath = ['', 'Us' + 'ers', 'alice', 'workspace'].join('/');
  fs.writeFileSync(notesPath, makeNotes({ outside: `Local host path: ${aliceHomePath}` }));
  commitAll('host home path outside C9-SIGNOFF');
  const homeOutside = await runC9({ repoRoot: repo, final: true, checkEvidence: true });
  assert.equal(homeOutside.status, 'FAIL');
  assert.equal(homeOutside.code, 'C9_EVIDENCE_SANITIZATION');
  const homeOutsideSanitization = homeOutside.checks.find((check) => check.name === 'sanitization');
  assert.ok(homeOutsideSanitization, JSON.stringify(homeOutside.checks));
  assert.equal(homeOutsideSanitization.status, 'FAIL');
  assert.match(homeOutsideSanitization.detail, /\bmacos_home_path\b/);

  const sentinelSecret = 'secret-' + 'sentinel';
  fs.writeFileSync(notesPath, makeNotes({ outside: `Leaked token: ${sentinelSecret}` }));
  commitAll('secret outside C9-SIGNOFF');
  const secretOutside = await runC9({ repoRoot: repo, final: true, checkEvidence: true });
  assert.equal(secretOutside.status, 'FAIL');
  assert.equal(secretOutside.code, 'C9_EVIDENCE_SANITIZATION');
  const secretOutsideSanitization = secretOutside.checks.find((check) => check.name === 'sanitization');
  assert.ok(secretOutsideSanitization, JSON.stringify(secretOutside.checks));
  assert.equal(secretOutsideSanitization.status, 'FAIL');
  assert.match(secretOutsideSanitization.detail, /\bsentinel_secret\b/);
});

test('C4 captures blocked accesses before deleting its sandbox while keep=false', async () => {
  const repo = tempDir('c4-blocked');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'agent-lark-ui', version: VERSION }));
  const result = await runC4({ repoRoot: repo, keep: false, retain: false, protectedRoots: [repo] });
  assert.equal(result.status, 'FAIL');
  assert.ok(result.blockedAccesses >= 1, `blockedAccesses=${result.blockedAccesses}`);
  assert.equal(fs.existsSync(result.sandboxRoot), false);
});

function createGuardFixtureRepo(scriptSource) {
  const { repo, commitAll } = createGitRepo('run-gate-guard');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'agent-lark-ui', version: VERSION }));
  fs.writeFileSync(path.join(repo, 'scripts', 'tarball-hygiene-guard.mjs'), scriptSource);
  commitAll('fixture');
  return repo;
}

function runC1Fixture(repo, ephemeralHome) {
  const res = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'c1', '--json'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, HOME: ephemeralHome, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  let report = null;
  try {
    report = JSON.parse(res.stdout);
  } catch {}
  return { res, report };
}

test('run-gate propagates blocked guard accesses to stage.blockedAccesses and host_pollution', () => {
  const ephemeralHome = tempDir('run-gate-home');
  const repo = createGuardFixtureRepo(
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const root = process.argv[process.argv.indexOf('--root') + 1];",
      "try { fs.readFileSync(path.join(root, '.loopx', 'registry.json')); } catch {}",
      'process.stdout.write(JSON.stringify({ ok: true, findings: [], summary: { rules: 21, filesChecked: 116 } }));',
    ].join('\n'),
  );
  const { res, report } = runC1Fixture(repo, ephemeralHome);
  assert.equal(res.status, 1, res.stderr);
  assert.ok(report, res.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.stages[0].id, 'c1');
  assert.equal(report.stages[0].blockedAccesses, 1);
  assert.equal(report.host_pollution.blocked_accesses, 1);
  assert.ok(report.failures.some((failure) => failure.code === 'C10_HOST_ACCESS_BLOCKED'));
});

test('run-gate fails closed when a guard exits 0 with invalid, missing, or wrong-shape JSON', () => {
  const ephemeralHome = tempDir('run-gate-home');
  const outputs = [
    "process.stdout.write('not valid json');",
    "process.stdout.write('');",
    'process.stdout.write(JSON.stringify({}));',
    'process.stdout.write(JSON.stringify({ ok: true }));',
  ];
  for (const scriptSource of outputs) {
    const repo = createGuardFixtureRepo(scriptSource);
    const { res, report } = runC1Fixture(repo, ephemeralHome);
    assert.equal(res.status, 1, `${scriptSource} ${res.stderr}`);
    assert.ok(report, `${scriptSource} ${res.stdout}`);
    assert.equal(report.ok, false);
    assert.equal(report.stages[0].status, 'FAIL');
    assert.equal(report.stages[0].failures[0].code, 'C1_TARBALL_HYGIENE_FAILED');
    assert.match(report.stages[0].checks[0].detail, /C1_TARBALL_HYGIENE_FAILED/);
  }
});

test('C10 host-guard self-test passes the full guarded surface, glob safety and drift checks', async () => {
  const result = await runC10({ keep: false });
  assert.equal(result.status, 'PASS', JSON.stringify(result.failures));
  assert.equal(result.id, 'c10');
  assert.equal(result.host_pollution.invalidation, 'none');
  assert.equal(result.host_pollution.before_digest, result.host_pollution.after_digest);
  const names = result.checks.map((check) => check.name);
  assert.ok(names.includes('host_access_log'));
  assert.ok(names.includes('host_guard_surface_drift'));
  assert.ok(names.includes('host_guard_selftest'));
  assert.ok(names.includes('fixture_snapshot_equal'));
  assert.ok(names.includes('env_isolation_positive'));
  assert.ok(names.includes('env_leak_protected_root_value'));
  assert.ok(names.includes('env_leak_control_log_outside'));
  assert.ok(names.includes('env_leak_node_options_arbitrary'));
  assert.ok(names.includes('env_leak_node_options_suffix_bypass'));
  assert.ok(names.includes('env_leak_node_options_duplicate'));
  assert.ok(names.includes('env_leak_node_options_relative'));
});

test('protectedRoots classifies gate and environment roots with sanitized labels', () => {
  const home = path.join(workDir, 'home-classes');
  const repoRoot = path.join(workDir, 'repo-classes');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repoRoot, { recursive: true });
  const envFile = path.join(workDir, 'outside-lark.env');
  const roots = protectedRoots({ home, repoRoot, env: { AGENT_ENV_FILE: envFile } });
  const byPath = new Map(roots.map((root) => [root.path, root]));
  assert.equal(byPath.get(path.join(repoRoot, '.loopx')).class, 'gate');
  assert.equal(byPath.get(path.join(repoRoot, '.env')).class, 'gate');
  assert.equal(byPath.get(path.join(repoRoot, '.runtime')).class, 'gate');
  assert.equal(byPath.get(path.join(repoRoot, '.loopx', 'registry.json')).class, 'gate');
  assert.equal(byPath.get(path.join(home, '.loopx', 'registry.global.json')).class, 'gate');
  assert.equal(byPath.get(path.join(home, '.codex')).class, 'environment');
  assert.equal(byPath.get(path.join(home, '.claude')).class, 'environment');
  assert.equal(byPath.get(path.join(home, '.cursor')).class, 'environment');
  assert.equal(byPath.get(path.join(home, '.config', 'agent-lark-ui')).class, 'environment');
  assert.equal(byPath.get(envFile).class, 'environment');
  assert.equal(byPath.get(envFile).label, '<env:AGENT_ENV_FILE>');
  for (const root of roots) {
    assert.equal(root.label.includes(home), false);
    assert.equal(root.label.includes(repoRoot), false);
  }
  const gateClasses = roots.map((root) => root.class);
  const firstEnvironment = gateClasses.indexOf('environment');
  if (firstEnvironment !== -1) {
    assert.ok(gateClasses.slice(firstEnvironment).every((entry) => entry === 'environment'));
  }
});

test('snapshots detect missing roots, classify diffs, and fail closed on truncation', () => {
  const root = path.join(workDir, 'snap-root');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'one');
  const missing = path.join(workDir, 'snap-missing');
  const envRoot = path.join(workDir, 'snap-env');
  fs.mkdirSync(envRoot, { recursive: true });
  const snapshotRoots = [
    { path: root, class: 'gate', label: 'gate-root' },
    { path: envRoot, class: 'environment', label: 'env-root' },
    { path: missing, class: 'environment', label: 'missing-root' },
  ];
  const before = takeSnapshot(snapshotRoots);
  assert.equal(before.roots[0].exists, true);
  assert.equal(before.roots[1].exists, true);
  assert.equal(before.roots[2].exists, false);
  const fileEntry = before.roots[0].entries.find((entry) => entry.rel === 'a.txt');
  assert.equal(fileEntry.type, 'file');
  assert.match(fileEntry.sha256, /^[0-9a-f]{64}$/);
  fs.writeFileSync(path.join(root, 'a.txt'), 'two');
  fs.writeFileSync(path.join(envRoot, 'new.txt'), 'new');
  fs.mkdirSync(missing, { recursive: true });
  fs.writeFileSync(path.join(missing, 'new.txt'), 'new');
  const after = takeSnapshot(snapshotRoots);
  const diff = diffSnapshots(before, after);
  assert.ok(diff.byClass.gate.some((entry) => entry.rel === 'a.txt' && entry.change === 'sha256'));
  assert.ok(diff.byClass.environment.some((entry) => entry.rel === 'new.txt' && entry.change === 'added'));
  for (const entry of diff.mutated) {
    assert.equal(entry.root.includes(workDir), false);
  }

  const deepRoot = path.join(workDir, 'deep-root');
  let cursor = deepRoot;
  fs.mkdirSync(cursor, { recursive: true });
  for (let depth = 0; depth < 11; depth += 1) {
    cursor = path.join(cursor, `d${depth}`);
    fs.mkdirSync(cursor, { recursive: true });
  }
  let error = null;
  try {
    takeSnapshot([{ path: deepRoot, class: 'gate', label: 'deep-root' }]);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  assert.equal(error.code, 'C10_SNAPSHOT_INCOMPLETE');
  assert.equal(error.snapshot.roots[0].truncated, true);
});

test('evaluateHostPollution classifies deterministic gate failures and environmental invalidation', () => {
  const gateRoot = path.join(workDir, 'eval-gate');
  const envRoot = path.join(workDir, 'eval-env');
  fs.mkdirSync(gateRoot, { recursive: true });
  fs.mkdirSync(envRoot, { recursive: true });
  fs.writeFileSync(path.join(gateRoot, 'state.json'), '{}');
  fs.writeFileSync(path.join(envRoot, 'state.json'), '{}');
  const roots = [
    { path: gateRoot, class: 'gate', label: '<repo>/.loopx' },
    { path: envRoot, class: 'environment', label: '~/.codex' },
  ];
  const before = takeSnapshot(roots);
  const clean = evaluateHostPollution({ before, after: before });
  assert.equal(clean.status, 'PASS');
  assert.equal(clean.host_pollution.invalidation, 'none');
  assert.equal(clean.host_pollution.before_digest, clean.host_pollution.after_digest);
  assert.deepEqual(clean.host_pollution.mutated_roots, []);
  assert.equal(clean.host_pollution.blocked_accesses, 0);
  assert.equal(clean.host_pollution.quiescent_prerequisite_met, true);

  fs.writeFileSync(path.join(gateRoot, 'state.json'), '{"changed":true}');
  const gateAfter = takeSnapshot(roots);
  const gateResult = evaluateHostPollution({ before, after: gateAfter });
  assert.equal(gateResult.status, 'FAIL');
  assert.equal(gateResult.code, 'C10_HOST_MUTATED');
  assert.equal(gateResult.host_pollution.invalidation, 'gate');
  assert.deepEqual(gateResult.host_pollution.mutated_roots, ['<repo>/.loopx']);
  assert.ok(gateResult.host_pollution.before_digest !== gateResult.host_pollution.after_digest);

  fs.writeFileSync(path.join(gateRoot, 'state.json'), '{}');
  const gateRestored = takeSnapshot(roots);
  fs.writeFileSync(path.join(envRoot, 'state.json'), '{"changed":true}');
  const envAfter = takeSnapshot(roots);
  const envResult = evaluateHostPollution({ before: gateRestored, after: envAfter });
  assert.equal(envResult.status, 'ENV_INVALIDATED');
  assert.equal(envResult.code, 'C10_ENVIRONMENT_MUTATED');
  assert.equal(envResult.host_pollution.invalidation, 'environmental');
  assert.deepEqual(envResult.host_pollution.mutated_roots, ['~/.codex']);
  assert.ok(envResult.failures.some((failure) => failure.code === 'C10_ENVIRONMENT_MUTATED'));

  const cases = /** @type {any[]} */ ([
    [{ blockedAccesses: 2 }, 'FAIL', 'C10_HOST_ACCESS_BLOCKED'],
    [{ environmentLeak: true }, 'FAIL', 'C10_ENV_LEAK'],
    [{ worktreeDirty: true }, 'FAIL', 'C10_WORKTREE_DIRTY'],
    [{ sandboxLeaks: ['agent-lark-ui-gate-leak'] }, 'FAIL', 'C10_SANDBOX_LEAK'],
    [{ snapshotError: 'snapshot incomplete' }, 'FAIL', 'C10_SNAPSHOT_INCOMPLETE'],
  ]);
  for (const [overrides, status, code] of cases) {
    const options = { before: gateRestored, after: gateRestored, ...overrides };
    if (overrides.environmentLeak) {
      delete options.environmentLeak;
      options.envLeak = 'GATE_ENV_LEAK: child env leak';
    }
    const result = evaluateHostPollution(options);
    assert.equal(result.status, status, code);
    assert.equal(result.code, code);
    assert.ok(result.host_pollution.invalidation !== 'none');
    assert.ok(result.failures.some((failure) => failure.code === code));
  }
});

test('report helpers sanitize secrets, home paths, ordering and status semantics', () => {
  assert.equal(REPORT_VERSION, 1);
  assert.deepEqual(STAGE_STATUSES, ['PASS', 'FAIL', 'SKIP', 'MANUAL_PENDING', 'ENV_INVALIDATED']);
  assert.equal(redactSecrets('a secret-sentinel b', ['secret-sentinel']), 'a <redacted> b');
  assert.equal(sanitizeText(`path ${os.homedir()}/project`, { home: os.homedir() }), 'path ~/project');
  assert.deepEqual(sanitizeValue({ a: [`${os.homedir()}/x`], b: 1 }, { home: os.homedir() }), { a: ['~/x'], b: 1 });

  const stage = createStage({
    id: 'c1',
    title: 'C1',
    status: 'PASS',
    checks: [{ name: 'check', status: 'PASS', detail: 'ok' }],
    failures: [],
    durationMs: 12.4,
  });
  assert.equal(stage.duration_ms, 12);
  const report = createReport({
    version: VERSION,
    headSha: 'a'.repeat(40),
    mode: { codex: 'auto', keep: false },
    startedAt: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(report.report_version, 1);
  assert.equal(report.ok, true);
  const hostPollution = {
    before_digest: '1'.repeat(64),
    after_digest: '1'.repeat(64),
    mutated_roots: [],
    blocked_accesses: 0,
    invalidation: 'none',
    quiescent_prerequisite_met: true,
  };
  const options = { secrets: ['secret-sentinel'], home: os.homedir() };
  const first = finalizeReport(report, {
    stages: [stage],
    failures: [],
    hostPollution,
    finishedAt: '2026-12-21T00:00:01.000Z',
    options,
  });
  const second = finalizeReport(report, {
    stages: [stage],
    failures: [],
    hostPollution,
    finishedAt: '2026-12-21T00:00:01.000Z',
    options,
  });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(Object.keys(first), [
    'report_version',
    'ok',
    'version',
    'head_sha',
    'mode',
    'started_at',
    'finished_at',
    'stages',
    'host_pollution',
    'failures',
  ]);
  assert.equal(first.ok, true);

  const skip = createStage({ id: 'c8', title: 'C8', status: 'SKIP', checks: [], failures: [] });
  const pending = createStage({
    id: 'c9',
    title: 'C9',
    status: 'MANUAL_PENDING',
    code: 'MANUAL_PENDING',
    checks: [],
    failures: [],
  });
  const soft = finalizeReport(report, {
    stages: [stage, skip, pending],
    hostPollution,
    finishedAt: '2026-12-21T00:00:01.000Z',
    options,
  });
  assert.equal(soft.ok, true);

  const failing = finalizeReport(report, {
    stages: [
      createStage({
        id: 'c4',
        title: 'C4',
        status: 'FAIL',
        code: 'C4_INSTALL_FAILED',
        checks: [{ name: 'install', status: 'FAIL', detail: `failed at ${os.homedir()}/x secret-sentinel` }],
        failures: [
          {
            code: 'C4_INSTALL_FAILED',
            stage: 'c4',
            message: 'boom secret-sentinel',
            detail: `line1 ${os.homedir()}/x\nline2 secret-sentinel`,
          },
        ],
      }),
    ],
    hostPollution,
    finishedAt: '2026-12-21T00:00:01.000Z',
    options,
  });
  assert.equal(failing.ok, false);
  const text = JSON.stringify(failing);
  assert.equal(text.includes('secret-sentinel'), false);
  assert.equal(text.includes(`${os.homedir()}/x`), false);
  assert.ok(text.includes('<redacted>'));
  assert.ok(text.includes('~/x'));
  assert.equal(failing.stages[0].failures[0].detail, 'line1 ~/x\nline2 <redacted>');
  assert.equal(failing.failures[0].detail, 'line1 ~/x\nline2 <redacted>');

  const failingJsonChunks = [];
  printReport(failing, {
    json: true,
    stdout: /** @type {any} */ ({
      write(chunk) {
        failingJsonChunks.push(chunk);
        return true;
      },
    }),
  });
  assert.equal(failingJsonChunks.length, 1);
  assert.equal(failingJsonChunks[0].trim().split('\n').length, 1);
  assert.equal(JSON.parse(failingJsonChunks[0]).failures[0].detail, 'line1 ~/x\nline2 <redacted>');

  const failingHumanChunks = [];
  printReport(failing, {
    json: false,
    stdout: /** @type {any} */ ({
      write(chunk) {
        failingHumanChunks.push(chunk);
        return true;
      },
    }),
  });
  const failingHuman = failingHumanChunks.join('');
  assert.match(failingHuman, / {2}! C4_INSTALL_FAILED: boom <redacted>\n {4}line1 ~\/x\n {4}line2 <redacted>/);

  const invalidated = finalizeReport(report, {
    stages: [
      createStage({
        id: 'c10',
        title: 'C10',
        status: 'ENV_INVALIDATED',
        code: 'C10_ENVIRONMENT_MUTATED',
        checks: [],
        failures: [],
      }),
    ],
    hostPollution: { ...hostPollution, invalidation: 'environmental' },
    finishedAt: '2026-12-21T00:00:01.000Z',
    options,
  });
  assert.equal(invalidated.ok, false);

  const jsonChunks = [];
  printReport(first, {
    json: true,
    stdout: /** @type {any} */ ({
      write(chunk) {
        jsonChunks.push(chunk);
        return true;
      },
    }),
  });
  assert.equal(jsonChunks.length, 1);
  assert.equal(jsonChunks[0].trim().split('\n').length, 1);
  assert.equal(JSON.parse(jsonChunks[0]).report_version, 1);
  const human = [];
  printReport(first, {
    json: false,
    stdout: /** @type {any} */ ({
      write(chunk) {
        human.push(chunk);
        return true;
      },
    }),
  });
  assert.match(human.join(''), /\[PASS\] c1/);
  assert.match(human.join(''), /host_pollution:/);
});

test('mcp-client handles requests, notifications, tool calls, timeouts, protocol errors and close', async () => {
  const serverPath = path.join(workDir, 'fake-mcp-server.mjs');
  fs.writeFileSync(
    serverPath,
    [
      "let buffer = '';",
      'function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }',
      "process.stdin.on('data', (chunk) => {",
      '  buffer += chunk.toString("utf8");',
      "  let index = buffer.indexOf('\\n');",
      '  while (index !== -1) {',
      '    const line = buffer.slice(0, index).trim();',
      '    buffer = buffer.slice(index + 1);',
      '    if (line.length > 0) {',
      '      const message = JSON.parse(line);',
      '      if (message.id !== undefined) {',
      "        if (message.method === 'initialize') {",
      "          send({ jsonrpc: '2.0', id: message.id, result: { serverInfo: { name: 'fake', version: '1.0.0' } } });",
      "        } else if (message.method === 'tools/call') {",
      '          const payload = { ok: true, args: message.params.arguments };',
      "          send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload } });",
      "        } else if (message.method === 'ping') {",
      "          send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'nope' } });",
      '        }',
      '      } else {',
      "        send({ jsonrpc: '2.0', method: 'notifications/seen', params: message.params });",
      '      }',
      '    }',
      "    index = buffer.indexOf('\\n');",
      '  }',
      '});',
      "process.stdin.on('end', () => process.exit(0));",
    ].join('\n'),
  );
  const client = createMcpClient({
    command: process.execPath,
    args: [serverPath],
    env: process.env,
    requestTimeoutMs: 150,
  });
  const init = await client.request('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(init.serverInfo.version, '1.0.0');
  assert.equal(client.notify('notifications/initialized', { ok: true }), true);
  const call = await client.callTool('echo', { value: 7 });
  assert.equal(call.payload.ok, true);
  assert.equal(call.payload.args.value, 7);
  await assert.rejects(client.request('ping'), /** @type {(error: any) => any} */ ((error) => error.code === -32000));
  await assert.rejects(
    client.request('slow'),
    /** @type {(error: any) => any} */ ((error) => error.code === 'MCP_TIMEOUT'),
  );
  const closed = await client.close();
  assert.ok(closed.notifications.some((message) => message.method === 'notifications/seen'));
  assert.deepEqual(client.protocolErrors, []);

  const badServer = path.join(workDir, 'bad-mcp-server.mjs');
  fs.writeFileSync(
    badServer,
    "process.stdin.once('data', () => { process.stdout.write('not-json\\n'); });\nsetTimeout(() => process.exit(0), 500);\n",
  );
  const badClient = createMcpClient({
    command: process.execPath,
    args: [badServer],
    env: process.env,
    requestTimeoutMs: 200,
  });
  await assert.rejects(
    badClient.request('initialize', {}),
    /** @type {(error: any) => any} */ ((error) => error.code === 'MCP_PROTOCOL_ERROR'),
  );
  await badClient.close();
  assert.ok(badClient.protocolErrors.length >= 1);
});

test('release-docs fails closed on sanitization, changelog, pending-marker and process violations', async () => {
  const fixtureRoot = path.join(workDir, 'release-docs-fixture');
  fs.cpSync(REPO_ROOT, fixtureRoot, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(REPO_ROOT, source);
      if (rel === '') return true;
      const first = rel.split(path.sep)[0];
      return first !== 'node_modules' && first !== '.git';
    },
  });
  const notesRel = `docs/releases/v${VERSION}.md`;
  const processRel = 'docs/release-process.md';
  const editFile = (rel, transform) => {
    const full = path.join(fixtureRoot, rel);
    const original = fs.readFileSync(full, 'utf8');
    fs.writeFileSync(full, transform(original));
    return () => fs.writeFileSync(full, original);
  };
  const base = await runReleaseDocs({ repoRoot: fixtureRoot });
  assert.equal(base.status, 'PASS', JSON.stringify(base.failures));

  const provenanceTokens =
    VERSION === '1.2.1'
      ? ['c67a08b6e9cc189ca59823ae187988b18202a250']
      : [
          '478f21394078b4e7cf856a59b7ea1777e9f811ef',
          'ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead',
          '2453be2e38435d1611daec7ff0c84590404a71ae',
        ];
  for (const token of provenanceTokens) {
    const restoreProvenance = editFile(notesRel, (text) => text.split(token).join('z'.repeat(token.length)));
    try {
      const result = await runReleaseDocs({ repoRoot: fixtureRoot });
      assert.equal(result.status, 'FAIL');
      assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_NOTES_SECTION_MISSING'));
    } finally {
      restoreProvenance();
    }
  }

  const restoreNotesTitleSuffix = editFile(notesRel, (text) =>
    text.replace(`# agent-lark-ui v${VERSION}`, `# agent-lark-ui v${VERSION}-rc.1`),
  );
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_NOTES_SECTION_MISSING'));
  } finally {
    restoreNotesTitleSuffix();
  }

  const restoreNotesSecret = editFile(notesRel, (text) => `${text}\nLARK_APP_SECRET=${'abc123def456ghi789'}\n`);
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_NOTES_SANITIZATION_FAILED'));
  } finally {
    restoreNotesSecret();
  }

  const restoreNotesHost = editFile(notesRel, (text) => `${text}\ninternal path ${HOST_PATH}/file\n`);
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_NOTES_SANITIZATION_FAILED'));
  } finally {
    restoreNotesHost();
  }

  const restoreProcessSecret = editFile(processRel, (text) => `${text}\nAuthorization: Bearer abcdefgh12345678\n`);
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_NOTES_SANITIZATION_FAILED'));
  } finally {
    restoreProcessSecret();
  }

  const restoreChangelog = editFile('CHANGELOG.md', (text) => text.replace(/Why|主要目的/g, 'Reason'));
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.ok(result.failures.some((failure) => failure.code === 'CHANGELOG_WHY_MISSING'));
  } finally {
    restoreChangelog();
  }

  const restorePending = editFile(notesRel, (text) => `${text}\n<!-- W4-T12:PENDING -->\n`);
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot, final: true });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_NOTES_SECTION_MISSING'));
    assert.ok(result.checks.some((check) => check.name === 'release_notes_pending_markers' && check.status === 'FAIL'));
  } finally {
    restorePending();
  }

  const restoreProcessHeading = editFile(processRel, (text) =>
    text.replace('## Post-publish verification', '## Post-publish notes'),
  );
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_PROCESS_SECTION_MISSING'));
  } finally {
    restoreProcessHeading();
  }

  const restoreProcessDeprecate = editFile(processRel, (text) =>
    text.replace(`npm deprecate agent-lark-ui@${VERSION}`, 'npm deprecate agent-lark-ui@9.9.9'),
  );
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_PROCESS_SECTION_MISSING'));
  } finally {
    restoreProcessDeprecate();
  }

  const restorePackGuidance = editFile(processRel, (text) =>
    text.replace('npm pack --json --pack-destination', 'npm pack --dry-run --json'),
  );
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    assert.ok(result.failures.some((failure) => failure.code === 'RELEASE_PROCESS_SECTION_MISSING'));
  } finally {
    restorePackGuidance();
  }

  const restoreReadme = editFile('README.md', (text) => `${text}\nINB-001 planned\n`);
  try {
    const result = await runReleaseDocs({ repoRoot: fixtureRoot });
    if (VERSION === '1.0.0') {
      assert.ok(result.failures.some((failure) => failure.code === 'WAVE36_CLAIMED_SHIPPED'));
    } else {
      assert.equal(result.status, 'PASS', JSON.stringify(result.failures));
    }
  } finally {
    restoreReadme();
  }
  if (VERSION === '1.' + '1.0') {
    const restoreShippedDocumentation = editFile(notesRel, (text) => text.replaceAll('INB-001', 'INB-XXX'));
    try {
      const result = await runReleaseDocs({ repoRoot: fixtureRoot });
      assert.equal(result.status, 'FAIL');
      assert.ok(result.failures.some((failure) => failure.code === 'WAVE36_DOCUMENTATION_MISSING'));
    } finally {
      restoreShippedDocumentation();
    }
  }
});

test('release-docs validates synthetic 1.3.0 without Wave 3.6 tokens and enforces strict --final matrix checks', async () => {
  const futureVersion = '1.3.0';
  const fixtureRoot = tempDir('release-docs-v120');
  fs.cpSync(REPO_ROOT, fixtureRoot, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(REPO_ROOT, source);
      if (rel === '') return true;
      const first = rel.split(path.sep)[0];
      return first !== 'node_modules' && first !== '.git';
    },
  });

  const pkgPath = path.join(fixtureRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = futureVersion;
  pkg.files = [...pkg.files, `!docs/releases/v${futureVersion}.md`];
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const changelogPath = path.join(fixtureRoot, 'CHANGELOG.md');
  const origChangelog = fs.readFileSync(changelogPath, 'utf8');
  fs.writeFileSync(
    changelogPath,
    origChangelog.replace(
      '## Unreleased\n',
      [
        '## Unreleased',
        '',
        `## [${futureVersion}] - 2026-12-25`,
        '',
        'Why: Verify generic release-docs invariants for future versions.',
        '',
        '### What',
        '',
        '- Dynamic release gate validation without hardcoded version contracts.',
        '',
      ].join('\n'),
    ),
  );

  const notesRel = `docs/releases/v${futureVersion}.md`;
  const notesPath = path.join(fixtureRoot, notesRel);
  const makeFutureNotes = ({
    baseCommit = '0123456789abcdef0123456789abcdef01234567',
    matrixRows = [
      '| V12-T1 | Dynamic manifest invariants | PASS | `test/tarball-hygiene-guard.test.mjs` |',
      '| V12-T2 | Shared release-note validator | PASS | `test/release-gate-lib.test.mjs` |',
    ],
  } = {}) =>
    [
      `# agent-lark-ui v${futureVersion} Release Notes`,
      '',
      'Release date: 2026-12-25',
      '',
      `Base commit: \`${baseCommit}\``,
      '',
      '## Release summary',
      '',
      `\`v${futureVersion}\` introduces dynamic release invariants with zero historical Wave tokens.`,
      '',
      '## Evidence matrix',
      '',
      '| Slice | Scope | Status | Automated evidence |',
      '| --- | --- | --- | --- |',
      ...matrixRows,
      '',
      '## Dual-TZ test results',
      '',
      '- `TZ=UTC npm test` -> 1900 pass',
      '- `TZ=Asia/Shanghai npm test` -> 1900 pass',
      '',
      '## Tarball manifest',
      '',
      `- Filename: \`agent-lark-ui-${futureVersion}.tgz\``,
      `- SHA-256: \`${'a'.repeat(64)}\``,
      '- integrity: `sha512-syntheticintegrityvalue==`',
      '- Packed size: 600,000 bytes',
      '- Unpacked size: 2,500,000 bytes',
      '',
      '## Upgrade notes from v1.1.0',
      '',
      `1. Upgrade with \`npm install -g agent-lark-ui@${futureVersion}\`.`,
      '2. Restart any running bridge process.',
      '',
      '## Verification',
      '',
      'All release gate checks passed.',
      '',
      '## No-secrets note',
      '',
      'No secrets, credentials, or personal host paths are included.',
      '',
      '<!-- C9-SIGNOFF:START -->',
      '- Tarball SHA-256: `PENDING`',
      '<!-- C9-SIGNOFF:END -->',
      '',
    ].join('\n');

  fs.writeFileSync(notesPath, makeFutureNotes());

  const processPath = path.join(fixtureRoot, 'docs', 'release-process.md');
  const processText = [
    '# Release Process',
    '',
    '## Release gate stages',
    'Gate stages summary.',
    '',
    '## Exact-HEAD release sequence',
    `Pack \`agent-lark-ui-${futureVersion}.tgz\` and record evidence in \`docs/releases/v${futureVersion}.md\`.`,
    '',
    '## npm publish pre-flight checklist',
    '- `npm view agent-lark-ui version`',
    '- `npm whoami`',
    '- 2FA/OTP ready',
    '- `npm publish --dry-run --access public`',
    '- `npm pack --json --pack-destination <tmp>` and `shasum -a 256`',
    '- Verify `dist.integrity` and `dist.shasum`',
    '',
    '## Post-publish verification',
    `Install \`agent-lark-ui@${futureVersion}\` in a clean temp directory.`,
    '',
    '## Rollback and deprecation protocol',
    `Run \`npm deprecate agent-lark-ui@${futureVersion} "<reason>"\`.`,
    '',
    '## Human Gate 2 approval record',
    '- Gate 2 decision: `PENDING`',
    '',
    '## Scope boundary',
    `Scope boundary for v${futureVersion}.`,
    '',
  ].join('\n');
  fs.writeFileSync(processPath, processText);

  // Passes in both non-final and --final mode without any Wave 3.6 tokens.
  const nonFinal = await runReleaseDocs({ repoRoot: fixtureRoot, final: false });
  assert.equal(nonFinal.status, 'PASS', JSON.stringify(nonFinal.failures));
  assert.equal(
    nonFinal.checks.some((check) => check.name === 'wave36_documented' || check.name === 'wave36_not_claimed'),
    false,
  );

  const finalPass = await runReleaseDocs({ repoRoot: fixtureRoot, final: true });
  assert.equal(finalPass.status, 'PASS', JSON.stringify(finalPass.failures));

  // Non-final allows PENDING / W4-T12:PENDING rows, while --final rejects empty, invalid, and pending statuses.
  fs.writeFileSync(
    notesPath,
    makeFutureNotes({
      matrixRows: [
        '| V12-T1 | Dynamic manifest invariants | PASS | ok |',
        '| V12-T2 | Pending check | PENDING | pending |',
      ],
    }),
  );
  const nonFinalPending = await runReleaseDocs({ repoRoot: fixtureRoot, final: false });
  assert.equal(nonFinalPending.status, 'PASS', JSON.stringify(nonFinalPending.failures));
  const finalPending = await runReleaseDocs({ repoRoot: fixtureRoot, final: true });
  assert.equal(finalPending.status, 'FAIL');
  assert.ok(finalPending.checks.some((check) => check.name === 'release_notes_matrix' && check.status === 'FAIL'));

  for (const badRow of [
    '| V12-T2 | Empty status |  | none |',
    '| V12-T2 | Invalid status | UNKNOWN | none |',
    '| V12-T2 | Marker pending | <!-- W4-T12:PENDING --> | none |',
  ]) {
    fs.writeFileSync(
      notesPath,
      makeFutureNotes({
        matrixRows: ['| V12-T1 | Dynamic manifest invariants | PASS | ok |', badRow],
      }),
    );
    const badFinal = await runReleaseDocs({ repoRoot: fixtureRoot, final: true });
    assert.equal(badFinal.status, 'FAIL', `expected FAIL for row: ${badRow}`);
    assert.ok(
      badFinal.checks.some((check) => check.name === 'release_notes_matrix' && check.status === 'FAIL'),
      `expected release_notes_matrix FAIL for row: ${badRow}`,
    );
  }

  // Invalid base commit SHA fails closed for 1.3.0.
  fs.writeFileSync(notesPath, makeFutureNotes({ baseCommit: 'not-a-40-char-sha' }));
  const badSha = await runReleaseDocs({ repoRoot: fixtureRoot, final: false });
  assert.equal(badSha.status, 'FAIL');
  assert.ok(badSha.checks.some((check) => check.name === 'release_notes_header' && check.status === 'FAIL'));
});

test('run-gate --help, usage errors and c10 report contract', () => {
  const help = spawnSync(process.execPath, [RUN_GATE_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Release gate runner/);
  assert.match(help.stdout, /check:arch/);
  assert.match(help.stdout, /unit-tests/);
  assert.match(help.stdout, /offline \+ network-blocked under all-offline/);
  assert.match(help.stdout, /--offline\s+Force offline, network-blocked c4 install/);
  const missingStage = spawnSync(process.execPath, [RUN_GATE_PATH], { encoding: 'utf8' });
  assert.equal(missingStage.status, 2);
  const badStage = spawnSync(process.execPath, [RUN_GATE_PATH, '--stage', 'nope'], { encoding: 'utf8' });
  assert.equal(badStage.status, 2);
  const badMode = spawnSync(process.execPath, [RUN_GATE_PATH, '--stage', 'c10', '--codex-mode', 'sometimes'], {
    encoding: 'utf8',
  });
  assert.equal(badMode.status, 2);
  const badOfflineValue = spawnSync(process.execPath, [RUN_GATE_PATH, '--stage', 'c4', '--offline=true'], {
    encoding: 'utf8',
  });
  assert.equal(badOfflineValue.status, 2);
  assert.match(badOfflineValue.stderr, /--offline does not take a value/);
  const conflictingOffline = spawnSync(process.execPath, [RUN_GATE_PATH, '--stage', 'all', '--offline'], {
    encoding: 'utf8',
  });
  assert.equal(conflictingOffline.status, 2);
  assert.match(conflictingOffline.stderr, /--offline cannot be combined with --stage all/);
  const reportPath = path.join(workDir, 'c10-report.json');
  const run = spawnSync(process.execPath, [RUN_GATE_PATH, '--stage', 'c10', '--json', '--report', reportPath], {
    encoding: 'utf8',
    timeout: 60000,
    env: process.env,
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.report_version, 1);
  assert.equal(report.ok, true);
  assert.equal(report.version, VERSION);
  assert.equal(report.stages[0].id, 'c10');
  assert.equal(report.stages[0].status, 'PASS');
  assert.equal(report.host_pollution.invalidation, 'none');
  assert.equal(report.host_pollution.blocked_accesses, 0);
  assert.equal(report.host_pollution.quiescent_prerequisite_met, true);
  assert.equal(report.host_pollution.before_digest, report.host_pollution.after_digest);
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath, 'utf8')), report);
  assert.equal(run.stdout.includes(workDir), false);
});

test('isInsideOrEqual accepts equal/descendant paths only', () => {
  assert.equal(isInsideOrEqual('/a/b', '/a/b'), true);
  assert.equal(isInsideOrEqual('/a/b/c', '/a/b'), true);
  assert.equal(isInsideOrEqual('/a/bc', '/a/b'), false);
  assert.equal(isInsideOrEqual('/a', '/a/b'), false);
});

test('check-helpers sortedKeys, deepEqual, listFilesRecursive, and createStageCollector behave consistently', () => {
  assert.deepEqual(sortedKeys({ b: 1, a: 2 }), ['a', 'b']);
  assert.deepEqual(sortedKeys(null), []);
  assert.deepEqual(sortedKeys(undefined), []);

  assert.equal(deepEqual({ a: [1, 2] }, { a: [1, 2] }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 2 }), false);

  const treeDir = tempDir('check-helpers-tree');
  fs.mkdirSync(path.join(treeDir, 'sub', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(treeDir, 'b.txt'), 'b');
  fs.writeFileSync(path.join(treeDir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(treeDir, 'sub', 'nested', 'c.txt'), 'c');
  assert.deepEqual(listFilesRecursive(treeDir), ['a.txt', 'b.txt', path.join('sub', 'nested', 'c.txt')]);
  assert.deepEqual(listFilesRecursive(path.join(treeDir, 'does-not-exist')), []);

  const standard = createStageCollector({
    id: 'c5',
    title: 'C5 stage',
    defaultFailureCode: 'C5_DEFAULT',
  });
  standard.addCheck('first', true, 'ok');
  const passResult = standard.finalize(2);
  assert.deepEqual(passResult, {
    blockedAccesses: 2,
    id: 'c5',
    title: 'C5 stage',
    status: 'PASS',
    checks: [{ name: 'first', status: 'PASS', detail: 'ok' }],
    failures: [],
  });
  assert.equal('code' in passResult, false);

  standard.addCheck('second', false, 'broken');
  const failResult = standard.finalize(0);
  assert.equal(failResult.status, 'FAIL');
  assert.deepEqual(failResult.failures, [{ code: 'C5_DEFAULT', stage: 'c5', message: 'broken' }]);

  const withCode = createStageCollector({
    id: 'c8',
    title: 'C8 stage',
    defaultFailureCode: 'C8_DEFAULT',
    includeCode: true,
  });
  assert.equal(withCode.finalize(0).code, null);
  withCode.addCheck('codex', false, 'failed', 'C8_CUSTOM');
  withCode.addCheck('codex2', false, 'second');
  const withCodeResult = withCode.finalize(1);
  assert.equal(withCodeResult.status, 'FAIL');
  assert.equal(withCodeResult.code, 'C8_CUSTOM');
  assert.equal(withCodeResult.blockedAccesses, 1);
  assert.equal(withCodeResult.failures.length, 2);

  const helperSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/release-gate/lib/check-helpers.mjs'), 'utf8');
  const helperSpecs = [...helperSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(helperSpecs.sort(), ['../../lib/guard-utils.mjs']);
  const guardUtilsSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/guard-utils.mjs'), 'utf8');
  const guardUtilsSpecs = [...guardUtilsSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(guardUtilsSpecs.sort(), ['node:fs', 'node:path']);

  const hostGuardSource = fs.readFileSync(HOST_GUARD_PATH, 'utf8');
  assert.equal(/\bimport\s+/.test(hostGuardSource), false);
  const requires = [...hostGuardSource.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.ok(requires.length > 0);
  assert.ok(requires.every((spec) => spec.startsWith('node:')));
});

test('static stage executes check:arch and fails on architecture violations', () => {
  const { repo, commitAll } = createGitRepo('static-arch-guard');
  const ephemeralHome = tempDir('static-arch-home');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'security'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'check-arch.mjs'), path.join(repo, 'scripts', 'check-arch.mjs'));
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        'check:tarball': 'node -e "console.log(\'tarball ok\')"',
        'check:version': 'node -e "console.log(\'version ok\')"',
        'check:links': 'node -e "console.log(\'links ok\')"',
        'check:docs-onboarding': 'node -e "console.log(\'onboarding ok\')"',
        'check:leaks': 'node -e "console.log(\'leaks ok\')"',
        'check:arch': 'node scripts/check-arch.mjs',
      },
    }),
  );
  fs.writeFileSync(path.join(repo, 'src', 'hitl-store.mjs'), 'export const store = {};\n');
  fs.writeFileSync(
    path.join(repo, 'src', 'security', 'bad.mjs'),
    "import { store } from '../hitl-store.mjs';\nexport const leaked = store;\n",
  );
  commitAll('arch violation fixture');

  const nodeBinDir = path.dirname(process.execPath);
  /** @type {Record<string, string | undefined>} */
  const cleanEnv = {
    ...process.env,
    HOME: ephemeralHome,
    PATH: `${nodeBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  delete cleanEnv.NODE_OPTIONS;
  delete cleanEnv.GATE_PROTECTED_ROOTS;
  delete cleanEnv.GATE_HOST_ACCESS_LOG;
  delete cleanEnv.GATE_NETWORK_LOG;

  const failRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'static', '--json'], {
    encoding: 'utf8',
    timeout: 60000,
    env: cleanEnv,
  });
  assert.equal(failRun.status, 1, failRun.stderr || failRun.stdout);
  const failReport = JSON.parse(failRun.stdout);
  assert.equal(failReport.ok, false);
  const staticFail = failReport.stages.find((stage) => stage.id === 'static');
  assert.ok(staticFail);
  assert.equal(staticFail.status, 'FAIL');
  assert.deepEqual(
    staticFail.checks.map((check) => check.name),
    ['check:tarball', 'check:version', 'check:links', 'check:docs-onboarding', 'check:leaks', 'check:arch'],
  );
  assert.equal(staticFail.checks.find((check) => check.name === 'check:arch')?.status, 'FAIL');
  assert.ok(staticFail.failures.some((failure) => failure.code === 'STATIC_CHECK_ARCH_FAILED'));

  fs.writeFileSync(path.join(repo, 'src', 'security', 'bad.mjs'), 'export const safe = true;\n');
  commitAll('fix arch violation');

  const passRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'static', '--json'], {
    encoding: 'utf8',
    timeout: 60000,
    env: cleanEnv,
  });
  assert.equal(passRun.status, 0, passRun.stderr || passRun.stdout);
  const passReport = JSON.parse(passRun.stdout);
  assert.equal(passReport.ok, true);
  const staticPass = passReport.stages.find((stage) => stage.id === 'static');
  assert.equal(staticPass?.status, 'PASS');
  assert.equal(staticPass?.checks.find((check) => check.name === 'check:arch')?.status, 'PASS');
});

test('unit-tests stage executes npm test and reports PASS and FAIL accurately', () => {
  const { repo, commitAll } = createGitRepo('unit-tests-stage');
  const ephemeralHome = tempDir('unit-tests-home');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        test: 'node -e "console.log(\'# tests 1\\n# pass 1\\n# fail 0\')"',
      },
    }),
  );
  commitAll('passing unit test fixture');

  const nodeBinDir = path.dirname(process.execPath);
  /** @type {Record<string, string | undefined>} */
  const cleanEnv = {
    ...process.env,
    HOME: ephemeralHome,
    PATH: `${nodeBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  delete cleanEnv.NODE_OPTIONS;
  delete cleanEnv.GATE_PROTECTED_ROOTS;
  delete cleanEnv.GATE_HOST_ACCESS_LOG;
  delete cleanEnv.GATE_NETWORK_LOG;

  const passRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests', '--json'], {
    encoding: 'utf8',
    timeout: 60000,
    env: cleanEnv,
  });
  assert.equal(passRun.status, 0, passRun.stderr || passRun.stdout);
  const passReport = JSON.parse(passRun.stdout);
  assert.equal(passReport.ok, true);
  assert.equal(passReport.stages.length, 1);
  assert.equal(passReport.stages[0].id, 'unit-tests');
  assert.equal(passReport.stages[0].status, 'PASS');
  assert.equal(passReport.stages[0].checks[0].name, 'npm_test');
  assert.equal(passReport.stages[0].checks[0].status, 'PASS');

  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  const sentinelToken = 'sentinel-unit-test-token-value';
  const tapEnv = {
    ...cleanEnv,
    GATE_TEST_TOKEN: sentinelToken,
  };
  fs.writeFileSync(
    path.join(repo, 'test', 'tap-failure.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('outer suite', async (t) => {",
      "  await t.test('nested assertion failure', () => {",
      `    assert.equal('actual-val', 'expected-val', 'mismatch at ${ephemeralHome}/workspace/demo.mjs (${sentinelToken})');`,
      '  });',
      '});',
      "test('passing baseline', () => {",
      '  assert.equal(1, 1);',
      '});',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        test: 'node --test --test-reporter=tap test/tap-failure.test.mjs',
      },
    }),
  );
  commitAll('realistic TAP failing unit test fixture');

  const tapFailJsonRun = spawnSync(
    process.execPath,
    [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests', '--json'],
    {
      encoding: 'utf8',
      timeout: 60000,
      env: tapEnv,
    },
  );
  assert.equal(tapFailJsonRun.status, 1, tapFailJsonRun.stderr || tapFailJsonRun.stdout);
  assert.equal(tapFailJsonRun.stdout.trim().split('\n').length, 1);
  assert.equal(tapFailJsonRun.stdout.includes(sentinelToken), false);
  assert.equal(tapFailJsonRun.stdout.includes(`${ephemeralHome}/workspace/demo.mjs`), false);
  const tapFailReport = JSON.parse(tapFailJsonRun.stdout);
  assert.equal(tapFailReport.report_version, 1);
  assert.equal(tapFailReport.ok, false);
  assert.equal(tapFailReport.stages[0].id, 'unit-tests');
  assert.equal(tapFailReport.stages[0].status, 'FAIL');
  assert.equal(tapFailReport.stages[0].code, 'UNIT_TESTS_FAILED');
  const tapFailure = tapFailReport.stages[0].failures.find((failure) => failure.code === 'UNIT_TESTS_FAILED');
  assert.ok(tapFailure);
  assert.match(tapFailure.message, /# fail \d+/);
  assert.match(tapFailure.message, /nested assertion failure/);
  assert.doesNotMatch(tapFailure.message, /# cancelled 0 \| # skipped 0/);
  assert.equal(typeof tapFailure.detail, 'string');
  assert.match(tapFailure.detail, /not ok \d+ - nested assertion failure/);
  assert.match(tapFailure.detail, /ERR_ASSERTION/);
  assert.match(tapFailure.detail, /~\/workspace\/demo\.mjs/);
  assert.match(tapFailure.detail, /<redacted>/);
  assert.equal(tapFailReport.failures[0].detail, tapFailure.detail);

  const tapFailHumanRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests'], {
    encoding: 'utf8',
    timeout: 60000,
    env: tapEnv,
  });
  assert.equal(tapFailHumanRun.status, 1, tapFailHumanRun.stderr || tapFailHumanRun.stdout);
  assert.equal(tapFailHumanRun.stdout.includes(sentinelToken), false);
  assert.equal(tapFailHumanRun.stdout.includes(`${ephemeralHome}/workspace/demo.mjs`), false);
  assert.match(tapFailHumanRun.stdout, / {2}! UNIT_TESTS_FAILED: npm test: # fail \d+: .*nested assertion failure/);
  assert.match(tapFailHumanRun.stdout, /\n {4}not ok \d+ - nested assertion failure/);
  assert.match(tapFailHumanRun.stdout, /\n {6}code: 'ERR_ASSERTION'/);

  // Spec reporter (Node 24+ default non-TTY reporter)
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        test: 'node --test --test-reporter=spec test/tap-failure.test.mjs',
      },
    }),
  );
  commitAll('realistic spec failing unit test fixture');

  const specFailJsonRun = spawnSync(
    process.execPath,
    [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests', '--json'],
    {
      encoding: 'utf8',
      timeout: 60000,
      env: tapEnv,
    },
  );
  assert.equal(specFailJsonRun.status, 1, specFailJsonRun.stderr || specFailJsonRun.stdout);
  assert.equal(specFailJsonRun.stdout.trim().split('\n').length, 1);
  assert.equal(specFailJsonRun.stdout.includes(sentinelToken), false);
  assert.equal(specFailJsonRun.stdout.includes(`${ephemeralHome}/workspace/demo.mjs`), false);
  const specFailReport = JSON.parse(specFailJsonRun.stdout);
  assert.equal(specFailReport.report_version, 1);
  assert.equal(specFailReport.ok, false);
  const specFailure = specFailReport.stages[0].failures.find((failure) => failure.code === 'UNIT_TESTS_FAILED');
  assert.ok(specFailure);
  assert.match(specFailure.message, /# fail \d+/);
  assert.match(specFailure.message, /nested assertion failure/);
  assert.equal(typeof specFailure.detail, 'string');
  assert.match(specFailure.detail, /✖ nested assertion failure/);
  assert.match(specFailure.detail, /ERR_ASSERTION/);
  assert.match(specFailure.detail, /~\/workspace\/demo\.mjs/);
  assert.match(specFailure.detail, /<redacted>/);
  assert.equal(specFailReport.failures[0].detail, specFailure.detail);

  const specFailHumanRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests'], {
    encoding: 'utf8',
    timeout: 60000,
    env: tapEnv,
  });
  assert.equal(specFailHumanRun.status, 1, specFailHumanRun.stderr || specFailHumanRun.stdout);
  assert.equal(specFailHumanRun.stdout.includes(sentinelToken), false);
  assert.equal(specFailHumanRun.stdout.includes(`${ephemeralHome}/workspace/demo.mjs`), false);
  assert.match(specFailHumanRun.stdout, / {2}! UNIT_TESTS_FAILED: npm test: # fail \d+: .*nested assertion failure/);
  assert.match(specFailHumanRun.stdout, /\n {4}✖ nested assertion failure/);
  assert.match(specFailHumanRun.stdout, /\n {6}AssertionError \[ERR_ASSERTION\]/);

  // Default reporter failure combined with raw stderr lines (covers TAP on Node 22 and spec on Node 24+)
  fs.writeFileSync(
    path.join(repo, 'test', 'tap-with-stderr.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('single failure', () => {",
      "  assert.equal(1, 2, 'one is not two');",
      '});',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        test: `node -e "console.error('stderr diagnostic for ${sentinelToken}')" && node --test test/tap-with-stderr.test.mjs`,
      },
    }),
  );
  commitAll('default reporter failure with stderr fixture');

  const tapStderrRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests', '--json'], {
    encoding: 'utf8',
    timeout: 60000,
    env: tapEnv,
  });
  assert.equal(tapStderrRun.status, 1, tapStderrRun.stderr || tapStderrRun.stdout);
  assert.equal(tapStderrRun.stdout.includes(sentinelToken), false);
  const tapStderrReport = JSON.parse(tapStderrRun.stdout);
  const tapStderrFailure = tapStderrReport.stages[0].failures.find((failure) => failure.code === 'UNIT_TESTS_FAILED');
  assert.ok(tapStderrFailure);
  assert.match(tapStderrFailure.detail, /(?:not ok 1 - |✖ )single failure/);
  assert.match(tapStderrFailure.detail, /stderr:\nstderr diagnostic for <redacted>/);

  // Non-TAP stderr crash fallback
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        test: 'node -e "console.error(\'expected failure\'); process.exit(1)"',
      },
    }),
  );
  commitAll('failing unit test stderr fallback fixture');

  const failRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests', '--json'], {
    encoding: 'utf8',
    timeout: 60000,
    env: cleanEnv,
  });
  assert.equal(failRun.status, 1, failRun.stderr || failRun.stdout);
  const failReport = JSON.parse(failRun.stdout);
  assert.equal(failReport.ok, false);
  assert.equal(failReport.stages[0].id, 'unit-tests');
  assert.equal(failReport.stages[0].status, 'FAIL');
  assert.equal(failReport.stages[0].code, 'UNIT_TESTS_FAILED');
  const stderrFailure = failReport.stages[0].failures.find((failure) => failure.code === 'UNIT_TESTS_FAILED');
  assert.ok(stderrFailure);
  assert.match(stderrFailure.message, /expected failure/);
  assert.equal(stderrFailure.detail, 'expected failure');

  // Bounded detail truncation when many tests fail
  fs.writeFileSync(
    path.join(repo, 'test', 'many-failures.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      'for (let i = 1; i <= 15; i += 1) {',
      "  test('bulk fail ' + i, () => {",
      "    assert.equal(i, -1, 'failure payload ' + i + ' ' + 'x'.repeat(120));",
      '  });',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      scripts: {
        test: 'node --test test/many-failures.test.mjs',
      },
    }),
  );
  commitAll('many failing tests bounding fixture');

  const boundedRun = spawnSync(process.execPath, [RUN_GATE_PATH, '--root', repo, '--stage', 'unit-tests', '--json'], {
    encoding: 'utf8',
    timeout: 60000,
    env: cleanEnv,
  });
  assert.equal(boundedRun.status, 1, boundedRun.stderr || boundedRun.stdout);
  const boundedReport = JSON.parse(boundedRun.stdout);
  const boundedFailure = boundedReport.stages[0].failures.find((failure) => failure.code === 'UNIT_TESTS_FAILED');
  assert.ok(boundedFailure);
  assert.equal(typeof boundedFailure.detail, 'string');
  assert.ok(boundedFailure.detail.length <= 4000, `detail exceeded 4000 chars: ${boundedFailure.detail.length}`);
  assert.ok(
    boundedFailure.detail.split('\n').length <= 40,
    `detail exceeded 40 lines: ${boundedFailure.detail.split('\n').length}`,
  );
  assert.match(boundedFailure.detail, /… \(truncated\)$/);
});

test('C4 offline mode installs tarball with network blocking active and fails closed without local deps', async () => {
  const offlinePass = await runC4({
    repoRoot: REPO_ROOT,
    keep: false,
    retain: false,
    offline: true,
    protectedRoots: [],
  });
  assert.equal(offlinePass.status, 'PASS', JSON.stringify(offlinePass.failures));
  const installCheck = offlinePass.checks.find((check) => check.name === 'install');
  assert.equal(installCheck?.status, 'PASS');
  assert.match(installCheck?.detail ?? '', /network blocked/);
  assert.equal(offlinePass.checks.find((check) => check.name === 'runtime_dependency')?.status, 'PASS');
  assert.equal(offlinePass.checks.find((check) => check.name === 'bin_version')?.status, 'PASS');
  assert.equal(offlinePass.checks.find((check) => check.name === 'bin_help')?.status, 'PASS');
  assert.equal(offlinePass.checks.find((check) => check.name === 'npm_ls')?.status, 'PASS');
  assert.equal(fs.existsSync(offlinePass.sandboxRoot), false);

  const missingDepRepo = tempDir('c4-offline-missing-dep');
  fs.writeFileSync(
    path.join(missingDepRepo, 'package.json'),
    JSON.stringify({
      name: 'agent-lark-ui',
      version: VERSION,
      dependencies: {
        '@larksuiteoapi/node-sdk': '^1.46.0',
      },
    }),
  );
  const offlineFail = await runC4({
    repoRoot: missingDepRepo,
    keep: false,
    retain: false,
    offline: true,
    protectedRoots: [],
  });
  assert.equal(offlineFail.status, 'FAIL');
  assert.equal(offlineFail.checks.find((check) => check.name === 'install')?.status, 'FAIL');
  assert.equal(fs.existsSync(offlineFail.sandboxRoot), false);
});

test('run-gate --stage c4 --offline executes c4 offline with network blocking active', () => {
  const ephemeralHome = tempDir('c4-offline-cli-home');
  const nodeBinDir = path.dirname(process.execPath);
  /** @type {Record<string, string | undefined>} */
  const cleanEnv = {
    ...process.env,
    HOME: ephemeralHome,
    PATH: `${nodeBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
  };
  delete cleanEnv.NODE_OPTIONS;
  delete cleanEnv.GATE_PROTECTED_ROOTS;
  delete cleanEnv.GATE_HOST_ACCESS_LOG;
  delete cleanEnv.GATE_NETWORK_LOG;

  const run = spawnSync(process.execPath, [RUN_GATE_PATH, '--stage', 'c4', '--offline', '--json'], {
    encoding: 'utf8',
    timeout: 120000,
    env: cleanEnv,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout);
  assert.equal(report.report_version, 1);
  assert.equal(report.ok, true);
  assert.equal(report.stages.length, 1);
  assert.equal(report.stages[0].id, 'c4');
  assert.equal(report.stages[0].status, 'PASS');
  const installCheck = report.stages[0].checks.find((check) => check.name === 'install');
  assert.equal(installCheck?.status, 'PASS');
  assert.equal(installCheck?.detail, 'installed offline into isolated sandbox project (network blocked)');
});

test('C10 harness skips absent optional fs APIs without synthetic GATE_HOST_ACCESS_BLOCKED errors', async () => {
  const c10Source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/release-gate/checks/c10-host-pollution.mjs'), 'utf8');
  assert.match(c10Source, /typeof fs\.lchmod === 'function'/);
  assert.match(c10Source, /typeof fs\.lchown === 'function'/);
  assert.match(c10Source, /typeof fs\.lutimes === 'function'/);
  assert.match(c10Source, /typeof fsp\[name\] !== 'function'/);
  assert.equal(
    /Object\.assign\(\s*new Error\([^)]*\)\s*,\s*\{\s*code:\s*'GATE_HOST_ACCESS_BLOCKED'/.test(c10Source),
    false,
    'c10 harness must not fabricate synthetic GATE_HOST_ACCESS_BLOCKED errors',
  );

  const result = await runC10({ keep: false });
  assert.equal(result.status, 'PASS', JSON.stringify(result.failures));
  const selfTestCheck = result.checks.find((check) => check.name === 'host_guard_selftest');
  const logCheck = result.checks.find((check) => check.name === 'host_access_log');
  assert.equal(selfTestCheck?.status, 'PASS');
  assert.equal(logCheck?.status, 'PASS');
  const blockedMatch = selfTestCheck.detail.match(/^(\d+)\s+blocked operations/);
  const loggedMatch = logCheck.detail.match(/^(\d+)\s+redacted log entries/);
  assert.ok(blockedMatch && loggedMatch, `unexpected check details: ${selfTestCheck.detail} | ${logCheck.detail}`);
  assert.ok(Number(loggedMatch[1]) >= Number(blockedMatch[1]) && Number(blockedMatch[1]) > 0);
});

test('installTarball writes a private sandbox manifest and passes strict npm ls without extraneous warnings', async () => {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-tarball-test-', keep: false });
  try {
    const fixtureRepo = path.join(sandbox.root, 'fixture-pkg');
    fs.mkdirSync(fixtureRepo, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(fixtureRepo, 'package.json'),
      `${JSON.stringify({ name: 'gate-tarball-fixture', version: '1.0.0', main: 'index.js' }, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(fixtureRepo, 'index.js'), 'module.exports = 42;\n');

    const env = sandboxEnv(sandbox, { network: false });
    const packed = await packTarball({ repoRoot: fixtureRepo, destDir: sandbox.pack, env });

    // Empty projectDir: installTarball should create a minimal private package.json and save the dependency.
    const installRes = await installTarball({ tarballPath: packed.tarballPath, projectDir: sandbox.project, env });
    assert.equal(installRes.code, 0, installRes.stderr);

    const manifestPath = path.join(sandbox.project, 'package.json');
    assert.equal(fs.existsSync(manifestPath), true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.private, true);
    assert.ok(manifest.dependencies?.['gate-tarball-fixture']);

    const lsRes = await runCommand({
      command: 'npm',
      args: ['ls', '--prefix', sandbox.project, '--omit=dev', '--json'],
      cwd: sandbox.project,
      env,
      timeoutMs: 60000,
    });
    assert.equal(lsRes.code, 0, `${lsRes.stdout}\n${lsRes.stderr}`);
    const parsedLs = JSON.parse(lsRes.stdout);
    assert.equal(Array.isArray(parsedLs.problems) ? parsedLs.problems.length : 0, 0, JSON.stringify(parsedLs.problems));

    // Existing package.json in projectDir should be preserved rather than overwritten.
    const existingProject = path.join(sandbox.root, 'existing-project');
    fs.mkdirSync(existingProject, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(existingProject, 'package.json'),
      `${JSON.stringify({ name: 'existing-host', version: '0.1.0', private: true, description: 'preserve-me' }, null, 2)}\n`,
    );
    const existingRes = await installTarball({ tarballPath: packed.tarballPath, projectDir: existingProject, env });
    assert.equal(existingRes.code, 0, existingRes.stderr);
    const existingManifest = JSON.parse(fs.readFileSync(path.join(existingProject, 'package.json'), 'utf8'));
    assert.equal(existingManifest.name, 'existing-host');
    assert.equal(existingManifest.description, 'preserve-me');
    assert.ok(existingManifest.dependencies?.['gate-tarball-fixture']);
  } finally {
    sandbox.cleanup();
  }
});
