import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RULES, runGuard } from '../scripts/tarball-hygiene-guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_PATH = fileURLToPath(new URL('../scripts/tarball-hygiene-guard.mjs', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;

let fixtureRoot;
let basePack;

function copyRepo(destination) {
  fs.cpSync(REPO_ROOT, destination, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(REPO_ROOT, source);
      if (rel === '') return true;
      const first = rel.split(path.sep)[0];
      return first !== 'node_modules' && first !== '.git';
    },
  });
}

function packFixture() {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: fixtureRoot,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.length, 1);
  return parsed;
}

function clonePack() {
  return JSON.parse(JSON.stringify(basePack));
}

function withFile(rel, content, fn) {
  const full = path.join(fixtureRoot, rel);
  const original = fs.existsSync(full) ? fs.readFileSync(full) : null;
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return fn();
  } finally {
    if (original === null) fs.rmSync(full, { force: true });
    else fs.writeFileSync(full, original);
  }
}

function withPackage(mutator, fn) {
  const full = path.join(fixtureRoot, 'package.json');
  const original = fs.readFileSync(full, 'utf8');
  try {
    const pkg = JSON.parse(original);
    const next = mutator(pkg) ?? pkg;
    fs.writeFileSync(full, `${JSON.stringify(next, null, 2)}\n`);
    return fn();
  } finally {
    fs.writeFileSync(full, original);
  }
}

function codesFor(result) {
  return result.findings.map((finding) => finding.code);
}

before(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-tarball-guard-'));
  copyRepo(fixtureRoot);
  basePack = packFixture();
});

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

test('RULES exposes the 21 stable C1 codes', () => {
  assert.equal(RULES.length, 21);
  for (const code of [
    'MF_PACKAGE_INVALID',
    'MF_FIELD_INVALID',
    'MF_BIN_INVALID',
    'MF_FILES_INVALID',
    'MF_EXPORTS_INVALID',
    'MF_DEPENDENCIES_INVALID',
    'MF_SCRIPTS_INVALID',
    'PACK_COMMAND_FAILED',
    'PACK_MANIFEST_INVALID',
    'PACK_NAME_MISMATCH',
    'PACK_VERSION_MISMATCH',
    'PACK_FILENAME_MISMATCH',
    'PACK_FORBIDDEN_ENTRY',
    'PACK_REQUIRED_MISSING',
    'PACK_EVIDENCE_INCLUDED',
    'PACK_ENTRY_COUNT_MISMATCH',
    'PACK_ASSET_MISSING',
    'TARBALL_SIZE_EXCEEDED',
    'CONTENT_SECRET_FOUND',
    'CONTENT_ENV_EXAMPLE_INVALID',
    'CONTENT_PACKAGE_INVALID',
  ]) {
    assert.ok(RULES.includes(code), `missing rule ${code}`);
  }
});

test('injected valid pack manifest passes and pack is checked', () => {
  const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.deepEqual(result.findings, []);
  assert.equal(result.summary.packChecked, true);
  assert.equal(result.summary.filesChecked, basePack[0].files.length);
  assert.ok(basePack[0].files.some((entry) => entry.path === 'docs/release-process.md'));
});

test('docs/release-process.md is optional only when absent from the working tree', () => {
  const releaseProcess = path.join(fixtureRoot, 'docs', 'release-process.md');
  const backup = fs.readFileSync(releaseProcess);
  const withoutProcess = clonePack();
  withoutProcess[0].files = withoutProcess[0].files.filter((entry) => entry.path !== 'docs/release-process.md');
  withoutProcess[0].entryCount = withoutProcess[0].files.length;
  try {
    fs.rmSync(releaseProcess);
    const validAbsent = runGuard({ root: fixtureRoot, packJson: withoutProcess });
    assert.equal(validAbsent.ok, true, JSON.stringify(validAbsent.findings));
  } finally {
    fs.writeFileSync(releaseProcess, backup);
  }
  const omitted = clonePack();
  omitted[0].files = omitted[0].files.filter((entry) => entry.path !== 'docs/release-process.md');
  omitted[0].entryCount = omitted[0].files.length;
  const result = runGuard({ root: fixtureRoot, packJson: omitted });
  assert.ok(codesFor(result).includes('PACK_REQUIRED_MISSING'));
});

test('metadata manifest rules fail closed with stable MF_* codes', () => {
  const cases = [
    ['MF_FIELD_INVALID', (pkg) => { pkg.version = 'not-semver'; }],
    ['MF_BIN_INVALID', (pkg) => { delete pkg.bin['agent-lark-send']; }],
    ['MF_FILES_INVALID', (pkg) => { pkg.files = ['src', 'bin']; }],
    ['MF_EXPORTS_INVALID', (pkg) => { pkg.exports = { '.': './src/index.mjs' }; }],
    ['MF_DEPENDENCIES_INVALID', (pkg) => { pkg.devDependencies = { eslint: '^9.0.0' }; }],
    ['MF_SCRIPTS_INVALID', (pkg) => { delete pkg.scripts['check:version']; }],
  ];
  for (const [code, mutator] of cases) {
    withPackage(mutator, () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes(code), `${code} not reported: ${JSON.stringify(codesFor(result))}`);
    });
  }
  const pkgPath = path.join(fixtureRoot, 'package.json');
  const original = fs.readFileSync(pkgPath, 'utf8');
  try {
    fs.writeFileSync(pkgPath, '{ invalid json');
    const invalid = runGuard({ root: fixtureRoot, packJson: clonePack() });
    assert.ok(codesFor(invalid).includes('MF_PACKAGE_INVALID'));
    assert.ok(codesFor(invalid).includes('CONTENT_PACKAGE_INVALID'));
  } finally {
    fs.writeFileSync(pkgPath, original);
  }
});

test('pack manifest rules fail closed with stable PACK_*/TARBALL_* codes', () => {
  const variants = [];
  variants.push(['PACK_MANIFEST_INVALID', () => []]);
  variants.push(['PACK_NAME_MISMATCH', () => {
    const pack = clonePack();
    pack[0].name = 'wrong-name';
    return pack;
  }]);
  variants.push(['PACK_VERSION_MISMATCH', () => {
    const pack = clonePack();
    pack[0].version = '9.9.9';
    return pack;
  }]);
  variants.push(['PACK_FILENAME_MISMATCH', () => {
    const pack = clonePack();
    pack[0].filename = 'wrong.tgz';
    return pack;
  }]);
  variants.push(['PACK_FORBIDDEN_ENTRY', () => {
    const pack = clonePack();
    pack[0].files.push({ path: 'test/evil.test.mjs', size: 1, mode: 420 });
    pack[0].entryCount = pack[0].files.length;
    return pack;
  }]);
  variants.push(['PACK_REQUIRED_MISSING', () => {
    const pack = clonePack();
    pack[0].files = pack[0].files.filter((entry) => entry.path !== 'README.md');
    pack[0].entryCount = pack[0].files.length;
    return pack;
  }]);
  variants.push(['PACK_EVIDENCE_INCLUDED', () => {
    const pack = clonePack();
    pack[0].files.push({ path: 'docs/releases/v1.0.0.md', size: 1, mode: 420 });
    pack[0].entryCount = pack[0].files.length;
    return pack;
  }]);
  variants.push(['PACK_ENTRY_COUNT_MISMATCH', () => {
    const pack = clonePack();
    pack[0].entryCount += 1;
    return pack;
  }]);
  variants.push(['PACK_ASSET_MISSING', () => {
    const pack = clonePack();
    pack[0].files = pack[0].files.filter((entry) => entry.path !== 'bin/agent-lark-send.mjs');
    pack[0].entryCount = pack[0].files.length;
    return pack;
  }]);
  variants.push(['TARBALL_SIZE_EXCEEDED', () => {
    const pack = clonePack();
    pack[0].size = 9999999;
    return pack;
  }]);
  for (const [code, makePack] of variants) {
    const result = runGuard({ root: fixtureRoot, packJson: makePack() });
    assert.ok(codesFor(result).includes(code), `${code} not reported: ${JSON.stringify(codesFor(result))}`);
  }
  const duplicated = clonePack();
  duplicated[0].files.push({ ...duplicated[0].files[0] });
  duplicated[0].entryCount = duplicated[0].files.length;
  assert.ok(codesFor(runGuard({ root: fixtureRoot, packJson: duplicated })).includes('PACK_MANIFEST_INVALID'));
});

test('content rules detect secrets, env placeholders, and packed package drift', () => {
  withFile('README.md', `${fs.readFileSync(path.join(fixtureRoot, 'README.md'), 'utf8')}\ntoken ${'cli_' + '0123456789abcdef'}\n`, () => {
    const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
    assert.ok(codesFor(result).includes('CONTENT_SECRET_FOUND'));
  });
  withFile('.env.example', 'LARK_APP_SECRET=supersecretvalue123456\n', () => {
    const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
    assert.ok(codesFor(result).includes('CONTENT_ENV_EXAMPLE_INVALID'));
  });
  const source = withPackage((pkg) => pkg, () => JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'package.json'), 'utf8')));
  assert.equal(source.version, VERSION);
});

test('pack command failure is reported when npm is unavailable', () => {
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = '';
    const result = runGuard({ root: fixtureRoot });
    assert.ok(codesFor(result).includes('PACK_COMMAND_FAILED'));
  } finally {
    process.env.PATH = oldPath;
  }
});

test('CLI supports --json, --help and exit codes 0/1/2', () => {
  const help = spawnSync(process.execPath, [GUARD_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const ok = spawnSync(process.execPath, [GUARD_PATH, '--root', fixtureRoot, '--no-pack', '--json'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const payload = JSON.parse(ok.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.summary.packChecked, false);
  const invalidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-tarball-bad-'));
  try {
    fs.writeFileSync(path.join(invalidDir, 'package.json'), '{');
    const failed = spawnSync(process.execPath, [GUARD_PATH, '--root', invalidDir, '--no-pack', '--json'], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    const badPayload = JSON.parse(failed.stdout);
    assert.equal(badPayload.ok, false);
    assert.ok(badPayload.findings.some((finding) => finding.code === 'MF_PACKAGE_INVALID'));
  } finally {
    fs.rmSync(invalidDir, { recursive: true, force: true });
  }
  const usage = spawnSync(process.execPath, [GUARD_PATH, '--bogus-flag'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});

test('guard has zero external dependencies', () => {
  const source = fs.readFileSync(GUARD_PATH, 'utf8');
  const matches = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(matches.length > 0);
  assert.ok(matches.every((specifier) => specifier.startsWith('node:')));
});
