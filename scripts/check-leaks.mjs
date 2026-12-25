import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isEntrypoint } from './lib/guard-cli.mjs';
import { CHECK_LEAKS_RULES, isAllowlistedLeakMatch } from './lib/secret-patterns.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const MAX_GIT_BUFFER = 64 * 1024 * 1024;

export const BINARY_EXTENSIONS = Object.freeze(
  new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.ico',
    '.webp',
    '.bmp',
    '.pdf',
    '.zip',
    '.gz',
    '.tgz',
    '.tar',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.otf',
    '.mp3',
    '.mp4',
    '.mov',
    '.wasm',
    '.exe',
    '.dll',
    '.so',
    '.dylib',
    '.bin',
    '.pyc',
  ]),
);

function gitLines(args, { cwd = process.cwd(), env = process.env } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BUFFER,
  });
  if (result.error) {
    throw new Error(`git ${args.join(' ')} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(
      `git ${args.join(' ')} exited with status ${result.status}${detail ? `: ${detail}` : ''}`,
    );
  }
  return result.stdout.split('\0').filter(Boolean);
}

function toGlobalRegex(re) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

export function runCheckLeaks({ cwd = process.cwd(), env = process.env } = {}) {
  const tracked = gitLines(['ls-files', '-z'], { cwd, env });
  if (tracked.length === 0) {
    throw new Error(
      'git ls-files returned 0 tracked files; refusing to pass an empty scan',
    );
  }
  const untracked = gitLines(['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd,
    env,
  });
  const files = Array.from(new Set([...tracked, ...untracked])).sort();

  const findings = [];
  const readErrors = [];
  let scannedCount = 0;

  for (const file of tracked) {
    if (file === '.env.example') continue;
    if (/(^|\/)\.env($|\.)/.test(file) || /(^|\/)\.runtime\//.test(file)) {
      findings.push({ file, line: 0, rule: 'secret_or_runtime_file_tracked' });
    }
  }

  const globalRules = CHECK_LEAKS_RULES.map((entry) => ({
    name: entry.name,
    re: toGlobalRegex(entry.re),
  }));

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      continue;
    }

    const fullPath = path.resolve(cwd, file);
    let text;
    try {
      text = fs.readFileSync(fullPath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        // Deleted unstaged path still listed in the git index.
        continue;
      }
      const code = error && error.code ? error.code : 'ERR_READ';
      const message = error instanceof Error ? error.message : String(error);
      readErrors.push({ file, code, message });
      continue;
    }

    scannedCount += 1;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const rule of globalRules) {
        let reportedForRule = false;
        for (const match of line.matchAll(rule.re)) {
          if (isAllowlistedLeakMatch(file, rule.name, match[0], match[1])) {
            continue;
          }
          if (!reportedForRule) {
            findings.push({ file, line: index + 1, rule: rule.name });
            reportedForRule = true;
          }
        }
      }
    }
  }

  return {
    ok: findings.length === 0 && readErrors.length === 0,
    filesScanned: scannedCount,
    trackedCount: tracked.length,
    findings,
    readErrors,
  };
}

if (isEntrypoint(SCRIPT_PATH)) {
  try {
    const result = runCheckLeaks();
    if (result.readErrors.length > 0) {
      for (const err of result.readErrors) {
        process.stderr.write(`check:leaks read error: ${err.file} [${err.code}]: ${err.message}\n`);
      }
    }
    if (result.findings.length > 0) {
      for (const finding of result.findings) {
        process.stderr.write(
          `${finding.file}${finding.line ? `:${finding.line}` : ''} [${finding.rule}]\n`,
        );
      }
    }
    if (result.readErrors.length > 0) {
      process.stderr.write(
        `check:leaks failed: ${result.readErrors.length} unreadable file(s)` +
          (result.findings.length > 0 ? `, ${result.findings.length} finding(s)` : '') +
          '\n',
      );
      process.exit(2);
    }
    if (result.findings.length > 0) {
      process.stderr.write(`check:leaks failed: ${result.findings.length} finding(s)\n`);
      process.exit(1);
    }
    process.stdout.write(
      `check:leaks passed: ${result.filesScanned} files scanned, ${result.trackedCount} tracked, 0 findings\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`check:leaks error: ${message}\n`);
    process.exit(2);
  }
}
