#!/usr/bin/env node
/**
 * Typecheck gate for agent-lark-ui (Step 0 bootstrap).
 *
 * The package ships plain ESM with zero build-time dependencies, so the
 * strongest available type-level gate is a full module parse: every
 * JavaScript module is checked with `node --check`, which validates syntax and
 * ESM linkage without executing code. Findings fail closed with exit 1.
 *
 * Zero-dependency; imports only Node builtins.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze(['TYPECHECK_PARSE_FAILED', 'TYPECHECK_NO_FILES', 'TYPECHECK_READ_FAILED']);

const SOURCE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.runtime', '.loopx']);
const MAX_CONCURRENCY = Math.max(1, Math.min(8, os.availableParallelism?.() ?? 4));

function walk(dir, out, errors, root) {
  if (!fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const rel = path.relative(root, dir).split(path.sep).join('/') || '.';
    errors.push({ rel, message: error?.message ?? String(error) });
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out, errors, root);
    } else if ((entry.isFile() || (entry.isSymbolicLink() && symlinkIsFile(full)))
        && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

function symlinkIsFile(full) {
  try {
    return fs.statSync(full).isFile();
  } catch {
    return false;
  }
}

function listModules(root, errors) {
  const files = [];
  walk(root, files, errors, root);
  return [...new Set(files)]
    .map((abs) => path.relative(root, abs).split(path.sep).join('/'))
    .sort();
}

function checkModule(root, rel) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', path.join(root, rel)], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({ rel, ok: false, message: error?.message ?? String(error) });
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ rel, ok: true, message: '' });
        return;
      }
      const detail = stderr
        .trim()
        .split(/\r?\n/)
        .slice(0, 6)
        .join(' | ');
      resolve({ rel, ok: false, message: detail || `node --check exited ${code}` });
    });
  });
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

export async function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const readErrors = [];
  const modules = listModules(resolvedRoot, readErrors);
  if (readErrors.length > 0) {
    return {
      ok: false,
      root: resolvedRoot,
      findings: readErrors.map(({ rel, message }) => ({
        code: 'TYPECHECK_READ_FAILED', path: rel, message,
      })),
      summary: { modules: modules.length, findings: readErrors.length },
    };
  }
  if (modules.length === 0) {
    return {
      ok: false,
      root: resolvedRoot,
      findings: [{ code: 'TYPECHECK_NO_FILES', path: '.', message: 'no JavaScript modules found to typecheck' }],
      summary: { modules: 0, findings: 1 },
    };
  }
  const results = await runPool(modules, MAX_CONCURRENCY, (rel) => checkModule(resolvedRoot, rel));
  const findings = results
    .filter((result) => !result.ok)
    .map((result) => ({ code: 'TYPECHECK_PARSE_FAILED', path: result.rel, message: result.message }));
  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: { modules: modules.length, findings: findings.length },
  };
}

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--root') {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new UsageError('--root requires a directory argument');
      options.root = next;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new UsageError('--root requires a directory argument');
      options.root = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

const USAGE = `Usage: node scripts/typecheck-gate.mjs [--root <dir>] [--json] [--help]

Options:
  --root <dir>   Repository root (default: repository root next to scripts/)
  --json         Print machine-readable JSON
  --help         Show this help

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
      const result = await runGuard({ root: options.root });
      if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) process.stdout.write(`typecheck-gate: OK (${result.summary.modules} modules parsed)\n`);
      else {
        for (const finding of result.findings) {
          process.stderr.write(`${finding.code} ${finding.path}: ${finding.message}\n`);
        }
        process.stderr.write(`typecheck-gate: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`typecheck-gate: ${error?.message ?? String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
