import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { HOOKS_DIR_NAME, installGitHooks } from '../scripts/install-git-hooks.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const INSTALLER_PATH = fileURLToPath(new URL('../scripts/install-git-hooks.mjs', import.meta.url));
const PRE_COMMIT_PATH = path.join(REPO_ROOT, '.githooks', 'pre-commit');

function isolatedGitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

function runGit(args, cwd) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: isolatedGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createHooksFixture(dir) {
  const hooksDir = path.join(dir, '.githooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookFile = path.join(hooksDir, 'pre-commit');
  fs.writeFileSync(hookFile, '#!/bin/sh\nset -eu\nexit 0\n', { mode: 0o755 });
  return hookFile;
}

test('.githooks/pre-commit exists, is executable, and runs lint + typecheck in POSIX strict mode', () => {
  assert.ok(fs.existsSync(PRE_COMMIT_PATH), '.githooks/pre-commit must exist');
  const st = fs.statSync(PRE_COMMIT_PATH);
  assert.equal(st.mode & 0o111, 0o111, '.githooks/pre-commit must be executable');
  const content = fs.readFileSync(PRE_COMMIT_PATH, 'utf8');
  assert.match(content, /^#!\/bin\/sh\n/);
  assert.match(content, /^set -eu$/m);
  assert.match(content, /\bnpm run lint\b/);
  assert.match(content, /\bnpm run typecheck\b/);
});

test('scripts/install-git-hooks.mjs has zero external dependencies', () => {
  const source = fs.readFileSync(INSTALLER_PATH, 'utf8');
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0);
  assert.ok(
    specifiers.every((specifier) => specifier.startsWith('node:')),
    `non-builtin import detected: ${JSON.stringify(specifiers)}`,
  );
});

test('configures core.hooksPath to .githooks in a clean Git checkout and is idempotent', () => {
  withTempDir('agent-lark-ui-hooks-git-', (dir) => {
    const init = runGit(['init'], dir);
    assert.equal(init.status, 0, init.stderr);
    createHooksFixture(dir);

    const first = installGitHooks({ root: dir, gitRunner: runGit });
    assert.equal(first.ok, true);
    assert.equal(first.status, 'configured');
    assert.equal(first.hooksPath, HOOKS_DIR_NAME);

    const configured = runGit(['config', '--local', '--get', 'core.hooksPath'], dir);
    assert.equal(configured.status, 0, configured.stderr);
    assert.equal(configured.stdout.trim(), '.githooks');

    const second = installGitHooks({ root: dir, gitRunner: runGit });
    assert.equal(second.ok, true);
    assert.equal(second.status, 'already-configured');
    assert.equal(second.hooksPath, HOOKS_DIR_NAME);
  });
});

test('skips cleanly when an existing custom core.hooksPath is configured', () => {
  withTempDir('agent-lark-ui-hooks-custom-', (dir) => {
    const init = runGit(['init'], dir);
    assert.equal(init.status, 0, init.stderr);
    createHooksFixture(dir);
    const setCustom = runGit(['config', '--local', 'core.hooksPath', '.custom-hooks'], dir);
    assert.equal(setCustom.status, 0, setCustom.stderr);

    const result = installGitHooks({ root: dir, gitRunner: runGit });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'custom-hooks-path');
    assert.equal(result.hooksPath, '.custom-hooks');

    const after = runGit(['config', '--local', '--get', 'core.hooksPath'], dir);
    assert.equal(after.status, 0);
    assert.equal(after.stdout.trim(), '.custom-hooks');
  });
});

test('skips cleanly outside a Git repository via CLI and makes no file changes', () => {
  withTempDir('agent-lark-ui-hooks-nongit-', (dir) => {
    const beforeEntries = fs.readdirSync(dir);
    const cli = spawnSync(process.execPath, [INSTALLER_PATH], {
      cwd: dir,
      encoding: 'utf8',
      env: isolatedGitEnv(),
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(fs.readdirSync(dir), beforeEntries);

    // Even if .githooks/pre-commit exists in a non-Git directory, it still skips cleanly.
    createHooksFixture(dir);
    const withHooksEntries = fs.readdirSync(dir).sort();
    const cliWithHooks = spawnSync(process.execPath, [INSTALLER_PATH], {
      cwd: dir,
      encoding: 'utf8',
      env: isolatedGitEnv(),
    });
    assert.equal(cliWithHooks.status, 0, cliWithHooks.stderr);
    assert.deepEqual(fs.readdirSync(dir).sort(), withHooksEntries);
    assert.equal(fs.existsSync(path.join(dir, '.git')), false);
  });
});

test('skips cleanly in a Git checkout missing .githooks directory (e.g. published package)', () => {
  withTempDir('agent-lark-ui-hooks-nodir-', (dir) => {
    const init = runGit(['init'], dir);
    assert.equal(init.status, 0, init.stderr);

    const result = installGitHooks({ root: dir, gitRunner: runGit });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'hooks-dir-missing');

    const check = runGit(['config', '--local', '--get', 'core.hooksPath'], dir);
    assert.notEqual(check.status, 0);
  });
});

test('does not alter parent repository core.hooksPath when invoked inside a nested directory', () => {
  withTempDir('agent-lark-ui-hooks-nested-', (dir) => {
    const init = runGit(['init'], dir);
    assert.equal(init.status, 0, init.stderr);

    const nestedPkg = path.join(dir, 'node_modules', 'agent-lark-ui');
    fs.mkdirSync(nestedPkg, { recursive: true });
    createHooksFixture(nestedPkg);

    const result = installGitHooks({ root: nestedPkg, gitRunner: runGit });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'not-git-checkout');

    const parentConfig = runGit(['config', '--local', '--get', 'core.hooksPath'], dir);
    assert.notEqual(parentConfig.status, 0);
  });
});

test('skips cleanly when git executable is unavailable', () => {
  withTempDir('agent-lark-ui-hooks-nogitbin-', (dir) => {
    fs.mkdirSync(path.join(dir, '.git'));
    createHooksFixture(dir);

    const result = installGitHooks({
      root: dir,
      gitRunner: /** @type {any} */ (
        () => ({
          error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }),
          status: null,
          stdout: '',
          stderr: '',
        })
      ),
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'git-unavailable-or-invalid');
  });
});
