#!/usr/bin/env node
/**
 * Docs link and internal-vocabulary guard for agent-lark-ui (C3).
 * Zero-dependency; imports only Node builtins.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
  'DOCS_LINK_BROKEN',
  'DOCS_LINK_OUTSIDE_ROOT',
  'README_INTERNAL_VOCAB',
  'DOCS_INTERNAL_VOCAB',
]);

const EXTERNAL_PREFIXES = ['http://', 'https://', 'mailto:', 'tel:', '#'];
const README_BANNED = [
  { label: 'ADR-', re: /(?<![A-Za-z0-9])ADR-/i },
  { label: 'REQ-W', re: /(?<![A-Za-z0-9])REQ-W/i },
  { label: 'specs/', re: /(?<![A-Za-z0-9])specs\//i },
  { label: 'LoopX', re: /(?<![A-Za-z0-9])LoopX(?![A-Za-z0-9])/i },
  { label: 'Phase 0', re: /(?<![A-Za-z0-9])Phase\s+0(?![0-9])/i },
  { label: 'Gate 1', re: /(?<![A-Za-z0-9])Gate\s+1(?![0-9])/i },
  { label: 'Gate 2', re: /(?<![A-Za-z0-9])Gate\s+2(?![0-9])/i },
  { label: 'contract hash', re: /(?<![A-Za-z0-9])contract\s+hash(?![A-Za-z0-9])/i },
  { label: 'W35-', re: /(?<![A-Za-z0-9])W35-/i },
  { label: 'W4-T', re: /(?<![A-Za-z0-9])W4-T/i },
];
const DOCS_BANNED = README_BANNED.slice(0, 3);
const RELEASE_BANNED = [README_BANNED[2]];

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function listMarkdownFiles(root) {
  const files = [];
  const readme = path.join(root, 'README.md');
  if (fs.existsSync(readme)) files.push('README.md');
  const walk = (dir, relDir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full, rel);
      else if (name.endsWith('.md')) files.push(rel);
    }
  };
  walk(path.join(root, 'docs'), 'docs');
  const skillsDir = path.join(root, 'skills');
  if (fs.existsSync(skillsDir)) {
    const walkSkills = (dir, relDir) => {
      for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const rel = `${relDir}/${name}`;
        const st = fs.lstatSync(full);
        if (st.isDirectory()) walkSkills(full, rel);
        else if (name === 'SKILL.md') files.push(rel);
      }
    };
    walkSkills(skillsDir, 'skills');
  }
  return files.sort((a, b) => {
    if (a === 'README.md') return b === 'README.md' ? 0 : 1;
    if (b === 'README.md') return -1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function stripInlineCode(line) {
  return line.replace(/(`+)(?:(?!\1).)*\1/g, (match) => ' '.repeat(match.length));
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeTarget(raw) {
  let target = raw.trim();
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
  return target;
}

function extractTargets(line) {
  const targets = [];
  const mdRe = /!?\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of line.matchAll(mdRe)) {
    targets.push(normalizeTarget(match[2]));
  }
  const htmlRe = /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of line.matchAll(htmlRe)) {
    targets.push(match[1] ?? match[2] ?? '');
  }
  return targets;
}

export function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    realRoot = resolvedRoot;
  }
  const findings = [];
  const files = listMarkdownFiles(resolvedRoot);
  let currentVersion = '1.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)) currentVersion = pkg.version;
  } catch {}
  const currentReleaseRel = `docs/releases/v${currentVersion}.md`;

  for (const rel of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(resolvedRoot, rel), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    const isRelease = rel.startsWith('docs/releases/');
    const specsLinkLines = new Set();
    let fence = null;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence !== null) {
        if (
          fenceMatch &&
          fenceMatch[1][0] === fence[0] &&
          fenceMatch[1].length >= fence.length &&
          line.trim() === fenceMatch[1].trim()
        ) {
          fence = null;
        }
        continue;
      }
      if (fenceMatch) {
        fence = fenceMatch[1];
        continue;
      }
      const cleaned = stripInlineCode(line);
      for (const rawTarget of extractTargets(cleaned)) {
        const target = normalizeTarget(rawTarget);
        if (target === '') continue;
        if (EXTERNAL_PREFIXES.some((prefix) => target.toLowerCase().startsWith(prefix))) continue;
        let pathPart = target.split('#')[0].split('?')[0];
        if (pathPart === '') continue;
        try {
          pathPart = decodeURIComponent(pathPart);
        } catch {}
        const resolved = path.resolve(path.dirname(path.join(resolvedRoot, rel)), pathPart);
        if (isRelease && isInsideRoot(resolvedRoot, resolved)) {
          const relToRoot = toPosix(path.relative(resolvedRoot, resolved));
          if (relToRoot === 'specs' || relToRoot.startsWith('specs/')) {
            specsLinkLines.add(index);
            findings.push({
              code: 'DOCS_INTERNAL_VOCAB',
              file: rel,
              line: index + 1,
              target: 'specs/',
              message: `${rel}:${index + 1} contains internal vocabulary token: specs/`,
            });
          }
        }
        if (!isInsideRoot(resolvedRoot, resolved)) {
          findings.push({
            code: 'DOCS_LINK_OUTSIDE_ROOT',
            file: rel,
            line: index + 1,
            target,
            message: `${rel}:${index + 1} link escapes repository root: ${target}`,
          });
          continue;
        }
        let exists = fs.existsSync(resolved);
        if (!exists && existsWithRealRoot(resolvedRoot, realRoot, resolved)) exists = true;
        if (!exists) {
          findings.push({
            code: 'DOCS_LINK_BROKEN',
            file: rel,
            line: index + 1,
            target,
            message: `${rel}:${index + 1} broken relative link: ${target}`,
          });
        }
      }
    }

    const isReadme = rel === 'README.md';
    const isCurrentRelease = rel === currentReleaseRel;
    const banned = isReadme ? README_BANNED : isRelease ? (isCurrentRelease ? RELEASE_BANNED : []) : DOCS_BANNED;
    const vocabCode = isReadme ? 'README_INTERNAL_VOCAB' : 'DOCS_INTERNAL_VOCAB';
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const token of banned) {
        if (isCurrentRelease && token.label === 'specs/' && specsLinkLines.has(index)) continue;
        if (token.re.test(line)) {
          findings.push({
            code: vocabCode,
            file: rel,
            line: index + 1,
            target: token.label,
            message: `${rel}:${index + 1} contains internal vocabulary token: ${token.label}`,
          });
        }
      }
    }
  }

  findings.sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.target !== b.target) return a.target < b.target ? -1 : 1;
    return 0;
  });

  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: { rules: RULES.length, filesChecked: files.length, findings: findings.length },
  };
}

function existsWithRealRoot(root, realRoot, resolved) {
  if (realRoot === root) return false;
  const rel = path.relative(root, resolved);
  return fs.existsSync(path.join(realRoot, rel));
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

const USAGE = `Usage: node scripts/docs-link-guard.mjs [--root <dir>] [--json] [--help]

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
      else if (result.ok) process.stdout.write(`docs-link-guard: OK (${result.summary.filesChecked} files)\n`);
      else {
        for (const finding of result.findings) {
          process.stdout.write(`${finding.code} ${finding.file}:${finding.line}: ${finding.message}\n`);
        }
        process.stdout.write(`docs-link-guard: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`docs-link-guard: ${error?.message ?? String(error)}\n`);
    process.exitCode = 2;
  }
}
