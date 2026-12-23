#!/usr/bin/env node
/**
 * Build gate for agent-lark-ui (Step 0 bootstrap).
 *
 * The package ships ESM source directly through `exports` and `bin` with no
 * compilation step, so the build gate verifies the publishable assembly:
 * package metadata parses, every `exports`/`bin`/`files` target exists inside
 * the repository, every bin target carries the Node shebang, and the relative
 * ESM import graph reachable from all entry points resolves to exact existing
 * files inside the repository. Findings fail closed with exit 1.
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
  'BUILD_PACKAGE_INVALID',
  'BUILD_BIN_INVALID',
  'BUILD_EXPORTS_INVALID',
  'BUILD_FILES_INVALID',
  'BUILD_NO_ENTRYPOINTS',
  'BUILD_IMPORT_UNRESOLVED',
  'BUILD_IMPORT_OUTSIDE_ROOT',
]);

const NODE_SHEBANG = '#!/usr/bin/env -S node --';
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

function normalizeRel(value) {
  return String(value).replace(/^\.\//, '').split(path.sep).join('/');
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function inspectTarget(lexicalRoot, realRoot, target) {
  if (!isInsideRoot(lexicalRoot, target)) return { state: 'outside' };
  let real;
  try {
    real = fs.realpathSync(target);
  } catch {
    return { state: 'missing' };
  }
  if (!isInsideRoot(realRoot, real)) return { state: 'outside' };
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { state: 'missing' };
  }
  return { state: stat.isFile() ? 'file' : 'directory', real };
}

function collectExportsTargets(exportsField, out = []) {
  if (typeof exportsField === 'string') out.push(exportsField);
  else if (exportsField && typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) collectExportsTargets(value, out);
  }
  return out;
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
 * Tokenize just enough JavaScript to separate identifiers, string literals,
 * template text/interpolations, comments, regex literals and punctuators.
 * Comments, regex bodies and template text are discarded so prose like
 * "migrated from './x'" never looks like an import, while code inside `${}`
 * interpolations is scanned normally.
 */
function tokenize(text) {
  const tokens = [];
  const frames = [];
  const parenKinds = [];
  const braceKinds = [];
  let index = 0;
  while (index < text.length) {
    const frame = frames[frames.length - 1];
    if (frame && frame.kind === 'template') {
      const ch = text[index];
      if (ch === '\\') {
        if (index + 1 < text.length) frame.value += text[index + 1];
        index += 2;
        continue;
      }
      if (ch === '`') {
        frames.pop();
        tokens.push({
          type: 'template',
          value: frame.hasInterpolation ? '' : frame.value,
          hasInterpolation: frame.hasInterpolation,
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
      frame.value += ch;
      index += 1;
      continue;
    }
    const ch = text[index];
    const next = text[index + 1];
    if (/\s/.test(ch)) {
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
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = '';
      index += 1;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
          if (index + 1 < text.length) value += text[index + 1];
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
      tokens.push({ type: 'string', value });
      continue;
    }
    if (ch === '`') {
      frames.push({ kind: 'template', value: '', hasInterpolation: false });
      index += 1;
      continue;
    }
    if (ch === '/' && isRegexStart(tokens)) {
      index += 1;
      let inClass = false;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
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
      tokens.push({ type: 'regex', value: '' });
      continue;
    }
    if (IDENT_START_RE.test(ch)) {
      let end = index + 1;
      while (end < text.length && IDENT_PART_RE.test(text[end])) end += 1;
      tokens.push({ type: 'ident', value: text.slice(index, end) });
      index = end;
      continue;
    }
    if (NUMBER_RE.test(ch)) {
      let end = index + 1;
      while (end < text.length && /[0-9A-Za-z._]/.test(text[end])) end += 1;
      tokens.push({ type: 'number', value: text.slice(index, end) });
      index = end;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      tokens.push({ type: 'punct', value: ch + next });
      index += 2;
      continue;
    }
    if (ch === '=' && next === '>') {
      tokens.push({ type: 'punct', value: '=>' });
      index += 2;
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      parenKinds.push(prev?.type === 'ident' && CONTROL_KEYWORDS.has(prev.value));
      tokens.push({ type: 'punct', value: '(' });
      index += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'punct', value: ')', closesControl: parenKinds.pop() ?? false });
      index += 1;
      continue;
    }
    if (ch === '{' && frame?.kind === 'interp') {
      frame.braces += 1;
      braceKinds.push(isBlockBraceStart(tokens[tokens.length - 1]));
      tokens.push({ type: 'punct', value: '{' });
      index += 1;
      continue;
    }
    if (ch === '}' && frame?.kind === 'interp') {
      index += 1;
      if (frame.braces === 0) {
        frames.pop();
      } else {
        frame.braces -= 1;
        tokens.push({ type: 'punct', value: '}', closesBlock: braceKinds.pop() ?? false });
      }
      continue;
    }
    if (ch === '{') {
      braceKinds.push(isBlockBraceStart(tokens[tokens.length - 1]));
      tokens.push({ type: 'punct', value: '{' });
      index += 1;
      continue;
    }
    if (ch === '}') {
      tokens.push({ type: 'punct', value: '}', closesBlock: braceKinds.pop() ?? false });
      index += 1;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    index += 1;
  }
  return tokens;
}

function literalSpecifier(token) {
  if (token?.type === 'string') return token.value;
  if (token?.type === 'template' && !token.hasInterpolation) return token.value;
  return null;
}

function extractSpecifiers(text) {
  const tokens = tokenize(text);
  const specifiers = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'ident') continue;
    const prev = tokens[index - 1];
    if (token.value === 'import') {
      if (prev?.type === 'punct' && prev.value === '.') continue;
      const next = tokens[index + 1];
      if (next?.type === 'string') {
        specifiers.push(next.value);
        continue;
      }
      if (next?.type === 'punct' && next.value === '(') {
        const literal = literalSpecifier(tokens[index + 2]);
        const after = tokens[index + 3];
        if (literal !== null && after?.type === 'punct' && (after.value === ')' || after.value === ',')) {
          specifiers.push(literal);
        }
      }
    } else if (token.value === 'from') {
      if (prev?.type === 'punct' && prev.value === '.') continue;
      const next = tokens[index + 1];
      if (next?.type === 'string') specifiers.push(next.value);
    }
  }
  return specifiers;
}

export function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const findings = [];
  const push = (code, filePath, message) => findings.push({ code, path: filePath, message });
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'package.json'), 'utf8'));
  } catch (error) {
    push('BUILD_PACKAGE_INVALID', 'package.json', error?.message ?? 'package.json is missing or invalid JSON');
    return { ok: false, root: resolvedRoot, findings, summary: { entrypoints: 0, modules: 0, findings: 1 } };
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    push('BUILD_PACKAGE_INVALID', 'package.json', 'package.json must be an object');
    return { ok: false, root: resolvedRoot, findings, summary: { entrypoints: 0, modules: 0, findings: 1 } };
  }
  let realRoot = resolvedRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    // keep lexical root; missing files are reported individually below
  }

  const entryPaths = [];
  for (const target of collectExportsTargets(pkg.exports)) {
    const rel = normalizeRel(target);
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') {
      push('BUILD_EXPORTS_INVALID', rel, 'exports target escapes repository root');
    } else if (info.state !== 'file') {
      push('BUILD_EXPORTS_INVALID', rel, 'exports target is missing');
    } else {
      entryPaths.push(rel);
    }
  }
  if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [name, target] of Object.entries(pkg.bin)) {
      const rel = normalizeRel(target);
      const full = path.resolve(resolvedRoot, rel);
      const info = inspectTarget(resolvedRoot, realRoot, full);
      if (info.state === 'outside') {
        push('BUILD_BIN_INVALID', rel, `bin target escapes repository root: ${name}`);
        continue;
      }
      if (info.state !== 'file') {
        push('BUILD_BIN_INVALID', rel, `bin target is missing: ${name}`);
        continue;
      }
      const firstLine = fs.readFileSync(full, 'utf8').split(/\r?\n/, 1)[0];
      if (firstLine !== NODE_SHEBANG) {
        push('BUILD_BIN_INVALID', rel, `bin target must start with "${NODE_SHEBANG}": ${name}`);
      }
      entryPaths.push(rel);
    }
  }
  for (const entry of pkg.files ?? []) {
    if (typeof entry !== 'string' || entry.startsWith('!')) continue;
    const rel = normalizeRel(entry);
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') push('BUILD_FILES_INVALID', rel, 'files entry escapes repository root');
    else if (info.state === 'missing') push('BUILD_FILES_INVALID', rel, 'files entry is missing');
  }

  if (entryPaths.length === 0) {
    push('BUILD_NO_ENTRYPOINTS', 'package.json', 'no exports or bin entry points found');
  }

  const queue = [...new Set(entryPaths)].map(normalizeRel);
  const seen = new Set();
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!/\.(?:mjs|js|cjs)$/.test(rel)) continue;
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') {
      push('BUILD_IMPORT_OUTSIDE_ROOT', rel, 'module resolves outside the repository root');
      continue;
    }
    if (info.state !== 'file') {
      push('BUILD_IMPORT_UNRESOLVED', rel, 'imported module does not exist');
      continue;
    }
    for (const specifier of extractSpecifiers(fs.readFileSync(full, 'utf8'))) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const candidate = path.resolve(resolvedRoot, path.dirname(rel), specifier);
      const candidateInfo = inspectTarget(resolvedRoot, realRoot, candidate);
      if (candidateInfo.state === 'outside') {
        push('BUILD_IMPORT_OUTSIDE_ROOT', rel, `import escapes repository root: ${specifier}`);
        continue;
      }
      if (candidateInfo.state !== 'file') {
        push('BUILD_IMPORT_UNRESOLVED', rel, `unresolved relative import: ${specifier}`);
        continue;
      }
      const targetRel = normalizeRel(path.relative(resolvedRoot, candidate));
      if (!seen.has(targetRel)) queue.push(targetRel);
    }
  }

  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: { entrypoints: entryPaths.length, modules: seen.size, findings: findings.length },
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

const USAGE = `Usage: node scripts/build-gate.mjs [--root <dir>] [--json] [--help]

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
        process.stdout.write(
          `build-gate: OK (${result.summary.entrypoints} entrypoints, ${result.summary.modules} modules resolved)\n`,
        );
      } else {
        for (const finding of result.findings) {
          process.stderr.write(`${finding.code} ${finding.path}: ${finding.message}\n`);
        }
        process.stderr.write(`build-gate: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`build-gate: ${error?.message ?? String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
