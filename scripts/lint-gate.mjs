#!/usr/bin/env node
/**
 * Lint gate for agent-lark-ui (Step 0 bootstrap).
 *
 * Zero-dependency source hygiene over the shipped code, tests, scripts and
 * documentation: line endings, indentation, trailing whitespace, raw conflict
 * markers, stray debug statements, focused tests (`.only(` / `only: true`)
 * and JSON syntax. Code-level rules are token-based so comments, strings,
 * regex literals and template text never produce false positives or hide
 * real statements. Findings fail closed with exit 1.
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
const TEST_CALLEES = new Set(['test', 'describe', 'it', 'suite']);
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const REGEX_AFTER_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
  'default',
]);
const REGEX_AFTER_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '?',
  '&',
  '|',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
]);
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_PART_RE = /[A-Za-z0-9_$]/;
const NUMBER_RE = /[0-9]/;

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

function isBlockBraceStart(prev) {
  if (!prev) return true;
  if (prev.type === 'punct') {
    return prev.value === ')' || prev.value === '=>' || prev.value === ';' || prev.value === '{' || prev.value === '}';
  }
  if (prev.type === 'ident') {
    return ['else', 'do', 'try', 'finally', 'catch', 'class'].includes(prev.value);
  }
  return false;
}

function isRegexStart(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === 'ident') return REGEX_AFTER_KEYWORDS.has(prev.value);
  if (prev.type === 'punct') {
    if (prev.value === ')') return Boolean(prev.closesControl);
    if (prev.value === '}') return Boolean(prev.closesBlock);
    if (prev.value === '--' || prev.value === '++') {
      const before = tokens[tokens.length - 2];
      if (!before) return false;
      if (['ident', 'number', 'string', 'template', 'regex'].includes(before.type)) return false;
      return !(before.type === 'punct' && (before.value === ')' || before.value === ']'));
    }
    return REGEX_AFTER_PUNCT.has(prev.value);
  }
  return false;
}

/**
 * Tokenize code with line numbers, skipping comments, regex literals and
 * template text while scanning `${}` interpolations as code.
 */
function tokenize(text) {
  const tokens = [];
  const frames = [];
  const parenKinds = [];
  const braceKinds = [];
  let index = 0;
  let line = 1;
  while (index < text.length) {
    const frame = frames[frames.length - 1];
    if (frame && frame.kind === 'template') {
      const ch = text[index];
      if (ch === '\\') {
        if (index + 1 < text.length) {
          frame.value += text[index + 1];
          if (text[index + 1] === '\n') line += 1;
        }
        index += 2;
        continue;
      }
      if (ch === '`') {
        frames.pop();
        tokens.push({
          type: 'template',
          value: frame.hasInterpolation ? '' : frame.value,
          hasInterpolation: frame.hasInterpolation,
          line: frame.startLine,
        });
        index += 1;
        continue;
      }
      if (ch === '$' && text[index + 1] === '{') {
        frame.hasInterpolation = true;
        frames.push({ kind: 'interp', braces: 0 });
        index += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      frame.value += ch;
      index += 1;
      continue;
    }
    const ch = text[index];
    const next = text[index + 1];
    if (/\s/.test(ch)) {
      if (ch === '\n') line += 1;
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      index += 2;
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] === '\n') line += 1;
        index += 1;
      }
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let value = '';
      index += 1;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
          if (index + 1 < text.length) {
            value += text[index + 1];
            if (text[index + 1] === '\n') line += 1;
          }
          index += 2;
          continue;
        }
        if (char === quote) {
          index += 1;
          break;
        }
        if (char === '\n') break;
        value += char;
        index += 1;
      }
      tokens.push({ type: 'string', value, line: startLine });
      continue;
    }
    if (ch === '`') {
      frames.push({ kind: 'template', value: '', hasInterpolation: false, startLine: line });
      index += 1;
      continue;
    }
    if (ch === '/' && isRegexStart(tokens)) {
      const startLine = line;
      index += 1;
      let inClass = false;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
          if (index + 1 < text.length && text[index + 1] === '\n') line += 1;
          index += 2;
          continue;
        }
        if (char === '[') inClass = true;
        else if (char === ']') inClass = false;
        else if (char === '/' && !inClass) {
          index += 1;
          break;
        } else if (char === '\n') {
          break;
        }
        index += 1;
      }
      while (index < text.length && /[A-Za-z]/.test(text[index])) index += 1;
      tokens.push({ type: 'regex', value: '', line: startLine });
      continue;
    }
    if (IDENT_START_RE.test(ch)) {
      let end = index + 1;
      while (end < text.length && IDENT_PART_RE.test(text[end])) end += 1;
      tokens.push({ type: 'ident', value: text.slice(index, end), line });
      index = end;
      continue;
    }
    if (NUMBER_RE.test(ch)) {
      let end = index + 1;
      while (end < text.length && /[0-9A-Za-z._]/.test(text[end])) end += 1;
      tokens.push({ type: 'number', value: text.slice(index, end), line });
      index = end;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      tokens.push({ type: 'punct', value: ch + next, line });
      index += 2;
      continue;
    }
    if (ch === '=' && next === '>') {
      tokens.push({ type: 'punct', value: '=>', line });
      index += 2;
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      parenKinds.push(prev?.type === 'ident' && CONTROL_KEYWORDS.has(prev.value));
      tokens.push({ type: 'punct', value: '(', line });
      index += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'punct', value: ')', closesControl: parenKinds.pop() ?? false, line });
      index += 1;
      continue;
    }
    if (ch === '{' && frame?.kind === 'interp') {
      frame.braces += 1;
      braceKinds.push(isBlockBraceStart(tokens[tokens.length - 1]));
      tokens.push({ type: 'punct', value: '{', line });
      index += 1;
      continue;
    }
    if (ch === '}' && frame?.kind === 'interp') {
      index += 1;
      if (frame.braces === 0) {
        frames.pop();
      } else {
        frame.braces -= 1;
        tokens.push({ type: 'punct', value: '}', closesBlock: braceKinds.pop() ?? false, line });
      }
      continue;
    }
    if (ch === '{') {
      braceKinds.push(isBlockBraceStart(tokens[tokens.length - 1]));
      tokens.push({ type: 'punct', value: '{', line });
      index += 1;
      continue;
    }
    if (ch === '}') {
      tokens.push({ type: 'punct', value: '}', closesBlock: braceKinds.pop() ?? false, line });
      index += 1;
      continue;
    }
    tokens.push({ type: 'punct', value: ch, line });
    index += 1;
  }
  return tokens;
}

function nearestBrace(bracketStack) {
  for (let index = bracketStack.length - 1; index >= 0; index -= 1) {
    if (bracketStack[index].char === '{') return bracketStack[index];
  }
  return null;
}

function lintCodeTokens(rel, isTest, text, findings) {
  const tokens = tokenize(text);
  const bracketStack = [];
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const prev = tokens[index - 1];
    const next = tokens[index + 1];
    if (token.type === 'ident' && token.value === DEBUG_TOKEN) {
      const isProperty = prev?.type === 'punct' && prev.value === '.';
      const isKey = next?.type === 'punct' && next.value === ':';
      if (!isProperty && !isKey) {
        findings.push({ code: 'LINT_DEBUGGER', path: rel, line: token.line, message: 'stray debug statement found' });
      }
    }
    if (isTest && token.type === 'ident' && token.value === 'only') {
      if (prev?.type === 'punct' && prev.value === '.' && next?.type === 'punct' && next.value === '(') {
        findings.push({ code: 'LINT_FOCUSED_TEST', path: rel, line: token.line, message: 'focused test (.only / only: true) found' });
      }
      const after = tokens[index + 2];
      if (next?.type === 'punct' && next.value === ':' && after?.type === 'ident' && after.value === 'true') {
        const brace = nearestBrace(bracketStack);
        if (brace?.isTestOptions) {
          findings.push({ code: 'LINT_FOCUSED_TEST', path: rel, line: token.line, message: 'focused test (.only / only: true) found' });
        }
      }
    }
    if (isTest && token.type === 'string' && token.value === 'only') {
      const after = tokens[index + 2];
      if (next?.type === 'punct' && next.value === ':' && after?.type === 'ident' && after.value === 'true') {
        const brace = nearestBrace(bracketStack);
        if (brace?.isTestOptions) {
          findings.push({ code: 'LINT_FOCUSED_TEST', path: rel, line: token.line, message: 'focused test (.only / only: true) found' });
        }
      }
    }
    if (token.type === 'punct') {
      if (token.value === '(') {
        const testOptionDepth = prev?.type === 'ident' && TEST_CALLEES.has(prev.value) ? depth + 1 : null;
        bracketStack.push({ char: '(', testOptionDepth });
        depth += 1;
      } else if (token.value === '[') {
        bracketStack.push({ char: '[' });
        depth += 1;
      } else if (token.value === '{') {
        let isTestOptions = false;
        if (isTest && prev?.type === 'punct' && (prev.value === ',' || prev.value === '(')) {
          isTestOptions = bracketStack.some((entry) => entry.char === '(' && entry.testOptionDepth === depth);
        }
        bracketStack.push({ char: '{', isTestOptions });
        depth += 1;
      } else if (token.value === ')' || token.value === ']' || token.value === '}') {
        bracketStack.pop();
        depth = Math.max(0, depth - 1);
      }
    }
  }
}

function lintFile(root, rel, findings) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const isCode = CODE_EXTENSIONS.has(path.extname(rel));
  const isTest = rel.startsWith('test/');
  if (text.includes('\r')) {
    findings.push({ code: 'LINT_CRLF', path: rel, line: 0, message: 'CRLF line ending found' });
  }
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    if (/^[ \t]*\t/.test(line)) {
      findings.push({ code: 'LINT_TAB_INDENT', path: rel, line: lineNo, message: 'tab indentation is not allowed' });
    }
    if (/[ \t]+$/.test(line)) {
      findings.push({ code: 'LINT_TRAILING_WHITESPACE', path: rel, line: lineNo, message: 'trailing whitespace found' });
    }
    if (CONFLICT_RE.test(line)) {
      findings.push({ code: 'LINT_CONFLICT_MARKER', path: rel, line: lineNo, message: 'merge conflict marker found' });
    }
  }
  if (isCode) lintCodeTokens(rel, isTest, text, findings);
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
