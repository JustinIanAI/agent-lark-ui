#!/usr/bin/env node
/**
 * Zero-dependency Git hooks installer for agent-lark-ui.
 * Wired to package.json "prepare" so fresh Git clones automatically configure
 * core.hooksPath to .githooks while published packages, CI builds without .git,
 * and environments with a custom core.hooksPath skip cleanly with exit code 0.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const HOOKS_DIR_NAME = '.githooks';
const REQUIRED_HOOK_NAME = 'pre-commit';

function defaultGitRunner(args, cwd) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function installGitHooks({ root = process.cwd(), gitRunner = defaultGitRunner } = {}) {
  const resolvedRoot = path.resolve(root);
  const hooksDir = path.join(resolvedRoot, HOOKS_DIR_NAME);
  const preCommitPath = path.join(hooksDir, REQUIRED_HOOK_NAME);

  if (!fs.existsSync(preCommitPath)) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'hooks-dir-missing',
      hooksPath: null,
    };
  }

  // Require .git (directory or worktree/submodule file) directly in resolvedRoot
  // so installing inside a parent repository's node_modules cannot alter it.
  if (!fs.existsSync(path.join(resolvedRoot, '.git'))) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'not-git-checkout',
      hooksPath: null,
    };
  }

  const insideTree = gitRunner(['rev-parse', '--is-inside-work-tree'], resolvedRoot);
  if (insideTree.error || insideTree.status !== 0 || (insideTree.stdout ?? '').trim() !== 'true') {
    return {
      ok: true,
      status: 'skipped',
      reason: 'git-unavailable-or-invalid',
      hooksPath: null,
    };
  }

  const topLevel = gitRunner(['rev-parse', '--show-toplevel'], resolvedRoot);
  if (topLevel.error || topLevel.status !== 0) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'git-unavailable-or-invalid',
      hooksPath: null,
    };
  }

  const realRoot = safeRealpath(resolvedRoot);
  const realTopLevel = safeRealpath((topLevel.stdout ?? '').trim());
  if (realTopLevel !== realRoot) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'nested-in-parent-repo',
      hooksPath: null,
    };
  }

  const current = gitRunner(['config', '--get', 'core.hooksPath'], resolvedRoot);
  if (current.error) {
    return {
      ok: true,
      status: 'skipped',
      reason: 'git-unavailable-or-invalid',
      hooksPath: null,
    };
  }

  const existingHooksPath = (current.stdout ?? '').trim();
  if (current.status === 0 && existingHooksPath !== '') {
    if (existingHooksPath === HOOKS_DIR_NAME) {
      return {
        ok: true,
        status: 'already-configured',
        reason: null,
        hooksPath: HOOKS_DIR_NAME,
      };
    }
    return {
      ok: true,
      status: 'skipped',
      reason: 'custom-hooks-path',
      hooksPath: existingHooksPath,
    };
  }

  const configure = gitRunner(['config', '--local', 'core.hooksPath', HOOKS_DIR_NAME], resolvedRoot);
  if (configure.error || configure.status !== 0) {
    return {
      ok: false,
      status: 'error',
      reason: configure.error?.message ?? (configure.stderr ?? '').trim() ?? 'git config failed',
      hooksPath: null,
    };
  }

  return {
    ok: true,
    status: 'configured',
    reason: null,
    hooksPath: HOOKS_DIR_NAME,
  };
}

function parseCliArgs(argv) {
  let root = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      root = argv[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, root };
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { help: false, root };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return safeRealpath(process.argv[1]) === safeRealpath(SCRIPT_PATH);
}

if (isDirectExecution()) {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`install-git-hooks: ${error.message}\n`);
    process.exit(2);
  }
  if (parsed.help) {
    process.stdout.write(
      'Usage: node scripts/install-git-hooks.mjs [--root <dir>] [--help]\n' +
        'Configures Git core.hooksPath to .githooks when run in a Git checkout.\n',
    );
    process.exit(0);
  }
  const result = installGitHooks({ root: parsed.root });
  if (!result.ok) {
    process.stderr.write(`install-git-hooks: failed (${result.reason})\n`);
    process.exit(1);
  }
  process.exit(0);
}
