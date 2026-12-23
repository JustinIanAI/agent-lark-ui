#!/usr/bin/env node
/**
 * Lint gate for agent-lark-ui (Step 0 bootstrap).
 *
 * Zero-dependency source hygiene over the shipped code, tests, scripts and
 * documentation: line endings, indentation, trailing whitespace, conflict
 * markers, stray debug statements, focused tests (`.only(` / `only: true`)
 * and JSON syntax. Findings fail closed with exit 1.
 *
 * Zero-dependency; imports only Node builtins.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
  'LINT_CRLF',
  'LINT_TAB_INDENT',
  'LINT_TRAILING_WHITESPACE',
  'LINT_CONFLICT_MARKER',
  'LINT_DEBUGGER',
  'LINT_FOCUSED_TEST',
  'LINT_JSON_INVALID',
]);

const SCAN_DIRS = ['bin', 'src', 'scripts', 'test', 'docs', 'skills', 'examples'];
const ROOT_FILES = ['package.json', 'package-lock.json', 'loopx-workflow.config.json', 'README.md', 'CHANGELOG.md', '.env.example'];
const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']);
const TEXT_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.example']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.runtime', '.loopx']);
const CONFLICT_RE = /^(?:<{7}|>{7}|={7})(?:\s|$)/;
const DEBUG_TOKEN = ['debug', 'ger'].join('');
const DEBUG_RE = new RegExp(`\\b${DEBUG_TOKEN}\\b`);
const FOCUSED_RE = /\.only\s*\(|\bonly\s*:\s*true\b/;

/**
 * Blank out comments, string/template contents and regex-free prose while
 * preserving line structure, so code rules never fire on comments or literals.
 */
function sanitizeCode(text) {
  const chars = [...text];
  let index = 0;
  let state = 'code';
  let quote = '';
  while (index < chars.length) {
    const ch = chars[index];
    const next = chars[index + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        state = 'lineComment';
        index += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        state = 'blockComment';
        index += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        chars[index] = ' ';
        state = quote === '`' ? 'template' : 'string';
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (state === 'lineComment') {
      if (ch === '\n') state = 'code';
      else chars[index] = ' ';
      index += 1;
      continue;
    }
    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        state = 'code';
        index += 2;
        continue;
      }
      if (ch !== '\n') chars[index] = ' ';
      index += 1;
      continue;
    }
    if (ch === '\\') {
      chars[index] = ' ';
      if (index + 1 < chars.length && chars[index + 1] !== '\n') chars[index + 1] = ' ';
      index += 2;
      continue;
    }
    if (ch === quote) {
      chars[index] = ' ';
      state = 'code';
      index += 1;
      continue;
    }
    if (ch === '\n' && state === 'string') {
      state = 'code';
      index += 1;
      continue;
    }
    if (ch !== '\n') chars[index] = ' ';
    index += 1;
  }
  return chars.join('');
}

function walk(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function listFiles(root) {
  const files = [];
  for (const dir of SCAN_DIRS) walk(path.join(root, dir), files);
  for (const name of ROOT_FILES) {
    const full = path.join(root, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) files.push(full);
  }
  return [...new Set(files)]
    .filter((abs) => {
      const base = path.basename(abs);
      if (base === '.env.example') return true;
      return TEXT_EXTENSIONS.has(path.extname(base));
    })
    .map((abs) => path.relative(root, abs).split(path.sep).join('/'))
    .sort();
}

function lintFile(root, rel, findings) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const isCode = CODE_EXTENSIONS.has(path.extname(rel));
  const isTest = rel.startsWith('test/');
  if (text.includes('\r')) {
    findings.push({ code: 'LINT_CRLF', path: rel, line: 0, message: 'CRLF line ending found' });
  }
  const lines = text.split(/\r?\n/);
  const codeLines = isCode ? sanitizeCode(text).split(/\r?\n/) : null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const codeLine = codeLines ? codeLines[index] ?? '' : line;
    const lineNo = index + 1;
    if (/^[ \t]*\t/.test(line)) {
      findings.push({ code: 'LINT_TAB_INDENT', path: rel, line: lineNo, message: 'tab indentation is not allowed' });
    }
    if (/[ \t]+$/.test(line)) {
      findings.push({ code: 'LINT_TRAILING_WHITESPACE', path: rel, line: lineNo, message: 'trailing whitespace found' });
    }
    if (CONFLICT_RE.test(codeLine)) {
      findings.push({ code: 'LINT_CONFLICT_MARKER', path: rel, line: lineNo, message: 'merge conflict marker found' });
    }
    if (isCode && DEBUG_RE.test(codeLine)) {
      findings.push({ code: 'LINT_DEBUGGER', path: rel, line: lineNo, message: 'stray debug statement found' });
    }
    if (isTest && isCode && FOCUSED_RE.test(codeLine)) {
      findings.push({ code: 'LINT_FOCUSED_TEST', path: rel, line: lineNo, message: 'focused test (.only / only: true) found' });
    }
  }
  if (path.extname(rel) === '.json') {
    try {
      JSON.parse(text);
    } catch (error) {
      findings.push({ code: 'LINT_JSON_INVALID', path: rel, line: 0, message: error?.message ?? 'invalid JSON' });
    }
  }
}

export function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const files = listFiles(resolvedRoot);
  const findings = [];
  for (const rel of files) lintFile(resolvedRoot, rel, findings);
  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: { files: files.length, rules: RULES.length, findings: findings.length },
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

const USAGE = `Usage: node scripts/lint-gate.mjs [--root <dir>] [--json] [--help]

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
      const result = runGuard({ root: options.root });
      if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) {
        process.stdout.write(`lint-gate: OK (${result.summary.files} files scanned, ${result.summary.rules} rules)\n`);
      } else {
        for (const finding of result.findings) {
          process.stderr.write(
            `${finding.code} ${finding.path}${finding.line ? `:${finding.line}` : ''}: ${finding.message}\n`,
          );
        }
        process.stderr.write(`lint-gate: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`lint-gate: ${error?.message ?? String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
