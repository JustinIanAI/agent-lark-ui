#!/usr/bin/env node
/**
 * Build gate for agent-lark-ui (Step 0 bootstrap).
 *
 * The package ships source directly through `exports` and `bin` with no
 * compilation step, so the build gate verifies the publishable assembly:
 * package metadata parses, every `exports`/`bin`/`files` target exists, every
 * bin target carries the Node shebang, and the relative ESM import graph
 * reachable from all entry points resolves inside the repository. Findings
 * fail closed with exit 1.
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
const RESOLVE_EXTENSIONS = ['.mjs', '.js', '.cjs', '.json'];
const FROM_RE = /\bfrom\s+['"]([^'"]+)['"]/;
const SIDE_EFFECT_IMPORT_RE = /^\s*import\s+['"]([^'"]+)['"]/;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/;

function normalizeRel(value) {
  return String(value).replace(/^\.\//, '').split(path.sep).join('/');
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function collectExportsTargets(exportsField, out = []) {
  if (typeof exportsField === 'string') out.push(exportsField);
  else if (exportsField && typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) collectExportsTargets(value, out);
  }
  return out;
}

function resolveRelative(root, fromRel, specifier) {
  const base = path.resolve(root, path.dirname(fromRel), specifier);
  const candidates = [base];
  if (!RESOLVE_EXTENSIONS.includes(path.extname(base))) {
    for (const ext of RESOLVE_EXTENSIONS) candidates.push(`${base}${ext}`);
    for (const ext of RESOLVE_EXTENSIONS) candidates.push(path.join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep probing candidates
    }
  }
  return null;
}

function extractSpecifiers(text) {
  const specifiers = [];
  for (const line of text.split(/\r?\n/)) {
    const staticMatch = FROM_RE.exec(line);
    if (staticMatch) specifiers.push(staticMatch[1]);
    const sideEffectMatch = SIDE_EFFECT_IMPORT_RE.exec(line);
    if (sideEffectMatch) specifiers.push(sideEffectMatch[1]);
    const dynamicMatch = DYNAMIC_IMPORT_RE.exec(line);
    if (dynamicMatch) specifiers.push(dynamicMatch[1]);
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

  const entryPaths = [];
  for (const target of collectExportsTargets(pkg.exports)) {
    const rel = normalizeRel(target);
    const full = path.resolve(resolvedRoot, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      push('BUILD_EXPORTS_INVALID', rel, 'exports target is missing');
    } else {
      entryPaths.push(rel);
    }
  }
  if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [name, target] of Object.entries(pkg.bin)) {
      const rel = normalizeRel(target);
      const full = path.resolve(resolvedRoot, rel);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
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
    const full = path.resolve(resolvedRoot, normalizeRel(entry));
    if (!fs.existsSync(full)) push('BUILD_FILES_INVALID', normalizeRel(entry), 'files entry is missing');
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
    if (!isInsideRoot(resolvedRoot, full)) {
      push('BUILD_IMPORT_OUTSIDE_ROOT', rel, 'module resolves outside the repository root');
      continue;
    }
    if (!fs.existsSync(full)) {
      push('BUILD_IMPORT_UNRESOLVED', rel, 'imported module does not exist');
      continue;
    }
    for (const specifier of extractSpecifiers(fs.readFileSync(full, 'utf8'))) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const candidate = path.resolve(resolvedRoot, path.dirname(rel), specifier);
      if (!isInsideRoot(resolvedRoot, candidate)) {
        push('BUILD_IMPORT_OUTSIDE_ROOT', rel, `import escapes repository root: ${specifier}`);
        continue;
      }
      const resolved = resolveRelative(resolvedRoot, rel, specifier);
      if (!resolved || !isInsideRoot(resolvedRoot, resolved)) {
        push('BUILD_IMPORT_UNRESOLVED', rel, `unresolved relative import: ${specifier}`);
        continue;
      }
      const targetRel = normalizeRel(path.relative(resolvedRoot, resolved));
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
