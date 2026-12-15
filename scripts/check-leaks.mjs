import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// Patterns are assembled from fragments so this script itself never contains
// a literal forbidden marker.
const FORBIDDEN = [
  { name: 'real_chat_id_fragment', re: new RegExp('oc_' + '6b00') },
  { name: 'real_user_id_fragment', re: new RegExp('ou_' + '7e71') },
  { name: 'personal_username', re: new RegExp('free' + 'cisco', 'i') },
  { name: 'absolute_home_path', re: new RegExp('/Us' + 'ers/') },
  { name: 'legacy_router_name', re: new RegExp('OKR' + ' Router') },
  { name: 'legacy_service_reference', re: new RegExp('laun' + 'chd', 'i') },
  { name: 'bundle_id_reference', re: new RegExp('com' + '\\.orca', 'i') },
];

function gitLines(args) {
  try {
    const out = execFileSync('git', args, { encoding: 'utf8' });
    return out.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

const tracked = gitLines(['ls-files', '-z']);
const untracked = gitLines(['ls-files', '-z', '--others', '--exclude-standard']);
const files = Array.from(new Set([...tracked, ...untracked])).sort();

const findings = [];

for (const file of tracked) {
  if (file === '.env.example') continue;
  if (/(^|\/)\.env($|\.)/.test(file) || /(^|\/)\.runtime\//.test(file)) {
    findings.push({ file, line: 0, rule: 'secret_or_runtime_file_tracked' });
  }
}

for (const file of files) {
  let text;
  try {
    text = fs.readFileSync(path.resolve(file), 'utf8');
  } catch {
    continue;
  }
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    for (const rule of FORBIDDEN) {
      if (rule.re.test(lines[index])) {
        findings.push({ file, line: index + 1, rule: rule.name });
      }
    }
  }
}

if (findings.length > 0) {
  for (const finding of findings) {
    process.stderr.write(
      `${finding.file}${finding.line ? `:${finding.line}` : ''} [${finding.rule}]\n`,
    );
  }
  process.stderr.write(`check:leaks failed: ${findings.length} finding(s)\n`);
  process.exit(1);
}

process.stdout.write(
  `check:leaks passed: ${files.length} files scanned, ${tracked.length} tracked, 0 findings\n`,
);
