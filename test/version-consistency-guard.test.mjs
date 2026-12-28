import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RULES, runGuard } from '../scripts/version-consistency-guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_PATH = fileURLToPath(new URL('../scripts/version-consistency-guard.mjs', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const STALE_LITERAL = ['0', '9', '2'].join('.');
const OTHER_VERSION = ['2', '3', '4'].join('.');
const OTHER_OLD_TOKEN = `v${['0', '9', '1'].join('.')}`;

let fixtureRoot;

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
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(destination, 'node_modules'), 'dir');
}

function withText(rel, mutate, fn) {
  const full = path.join(fixtureRoot, rel);
  const original = fs.existsSync(full) ? fs.readFileSync(full) : null;
  try {
    const current = original === null ? '' : original.toString('utf8');
    const next = mutate(current);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, next);
    return fn();
  } finally {
    if (original === null) fs.rmSync(full, { force: true });
    else fs.writeFileSync(full, original);
  }
}

function codesFor(result) {
  return result.findings.map((finding) => finding.code);
}

function createMinimalGenericRoot(version, { priorChangelogVersions = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-version-generic-'));
  const write = (rel, content) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  write('package.json', JSON.stringify({ name: 'agent-lark-ui', version }));
  write('package-lock.json', JSON.stringify({ version, packages: { '': { version } } }));
  write('src/mcp-server.mjs', `export const MCP_SERVER_VERSION = '${version}';\n`);
  write(
    'src/adapters/webhook.mjs',
    `export function buildUserAgent({ packageRoot }) {\n  return \`agent-lark-ui/\${readPackageVersion({ packageRoot })}\`;\n}\n`,
  );
  const priorSections = priorChangelogVersions
    .map((prior) => `\n## [${prior}] - 2026-01-01\n\nWhy: prior release.\n\nWhat: prior release.\n`)
    .join('');
  write(
    'CHANGELOG.md',
    `# Changelog\n\n## Unreleased\n\n## [${version}] - 2026-01-02\n\nWhy: test fixture.\n\nWhat: test fixture.\n${priorSections}`,
  );
  write(
    `docs/releases/v${version}.md`,
    [
      `# agent-lark-ui v${version} Release Notes`,
      '',
      'Release date: 2026-01-02',
      '',
      'Base commit: `0123456789abcdef0123456789abcdef01234567`',
      '',
      '## Release summary',
      '',
      `Release v${version} summary.`,
      '',
      '## Evidence matrix',
      '',
      '| Slice | Scope | Status | Evidence |',
      '| --- | --- | --- | --- |',
      '| R1 | Generic release checks | PASS | automated |',
      '',
      '## Dual-TZ test results',
      '',
      'UTC 100 pass; Asia/Shanghai 100 pass.',
      '',
      '## Tarball manifest',
      '',
      `Filename: agent-lark-ui-${version}.tgz`,
      '',
      '## Upgrade notes from v1.1.0',
      '',
      '1. Upgrade package.',
      '2. Restart service.',
      '',
      '## Verification',
      '',
      'All automated checks passed.',
      '',
      '## No-secrets note',
      '',
      'No secrets included.',
      '',
      '<!-- C9-SIGNOFF:START -->',
      '<!-- C9-SIGNOFF:END -->',
      '',
    ].join('\n'),
  );
  for (const rel of ['README.md', 'docs/QUICKSTART.md', 'docs/INTEGRATIONS.md', 'docs/AGENT-ONBOARDING.md']) {
    write(rel, `# Docs\n\nCurrent version v${version}.\n`);
  }
  return root;
}

function mockSpawn({ binVersion = VERSION, mcpVersion = VERSION, mcpName = 'agent-lark-ui' } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    if (args.length === 1 && path.basename(args[0]) === 'agent-lark-mcp.mjs') {
      const response = {
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: '2024-11-05', serverInfo: { name: mcpName, version: mcpVersion }, capabilities: {} },
      };
      return { status: 0, stdout: `${JSON.stringify(response)}\n`, stderr: '' };
    }
    if (args.length === 2) return { status: 0, stdout: `${binVersion}\n`, stderr: '' };
    return { status: 1, stdout: '', stderr: 'unexpected invocation' };
  };
  return { spawn, calls };
}

before(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-version-guard-'));
  copyRepo(fixtureRoot);
});

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

test('RULES exposes all 12 C2 codes', () => {
  assert.equal(RULES.length, 12);
  for (const code of [
    'VERSION_PACKAGE_INVALID',
    'VERSION_LOCKFILE_MISMATCH',
    'VERSION_LOCKFILE_INVALID',
    'VERSION_MCP_MISMATCH',
    'VERSION_MCP_LITERAL_MISSING',
    'VERSION_UA_NOT_DYNAMIC',
    'VERSION_BIN_MISMATCH',
    'VERSION_MCP_INIT_MISMATCH',
    'VERSION_CHANGELOG_MISSING',
    'VERSION_RELEASE_NOTES_MISSING',
    'VERSION_DOC_STALE',
    'VERSION_TEST_LITERAL_STALE',
  ]) {
    assert.ok(RULES.includes(code), `missing rule ${code}`);
  }
});

test('fixture passes static and runtime checks and cleans temp dirs', () => {
  const beforeDirs = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('agent-lark-ui-version-guard-'));
  const result = runGuard({ root: fixtureRoot, runRuntime: true });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.equal(result.version, VERSION);
  assert.deepEqual(result.findings, []);
  const afterDirs = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('agent-lark-ui-version-guard-'));
  assert.deepEqual(afterDirs.sort(), beforeDirs.sort());
});

test('guard is generic over a different semantic version and derives stale literals from CHANGELOG.md', () => {
  const genericRoot = createMinimalGenericRoot(OTHER_VERSION);
  try {
    const result = runGuard({ root: genericRoot, runRuntime: false });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.version, OTHER_VERSION);
    const mismatch = runGuard({ root: genericRoot, runRuntime: false, expectedVersion: ['3', '4', '5'].join('.') });
    assert.equal(mismatch.ok, false);
    assert.ok(codesFor(mismatch).includes('VERSION_PACKAGE_INVALID'));
  } finally {
    fs.rmSync(genericRoot, { recursive: true, force: true });
  }

  const futureVersion = '1.2.0';
  const priorVersion = ['1', '1', '0'].join('.');
  const futureRoot = createMinimalGenericRoot(futureVersion, { priorChangelogVersions: [priorVersion, STALE_LITERAL] });
  try {
    const pass = runGuard({ root: futureRoot, runRuntime: false });
    assert.equal(pass.ok, true, JSON.stringify(pass.findings));

    // Missing 40-char base commit SHA fails closed for generic version.
    const notesPath = path.join(futureRoot, 'docs', 'releases', `v${futureVersion}.md`);
    const originalNotes = fs.readFileSync(notesPath, 'utf8');
    fs.writeFileSync(notesPath, originalNotes.replace('0123456789abcdef0123456789abcdef01234567', 'shortsha'));
    const badSha = runGuard({ root: futureRoot, runRuntime: false });
    assert.ok(codesFor(badSha).includes('VERSION_RELEASE_NOTES_MISSING'));

    // Missing required heading fails closed for generic version.
    fs.writeFileSync(notesPath, originalNotes.replace('## Evidence matrix', '## Notes'));
    const missingHeading = runGuard({ root: futureRoot, runRuntime: false });
    assert.ok(codesFor(missingHeading).includes('VERSION_RELEASE_NOTES_MISSING'));
    fs.writeFileSync(notesPath, originalNotes);

    // Prior CHANGELOG version literal in test/ is detected dynamically without hardcoding a prior version.
    fs.mkdirSync(path.join(futureRoot, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(futureRoot, 'test', 'zz-stale-prior.test.mjs'),
      `export const prev = '${priorVersion}';\n`,
    );
    const stalePrior = runGuard({ root: futureRoot, runRuntime: false });
    const staleFindings = stalePrior.findings.filter((finding) => finding.code === 'VERSION_TEST_LITERAL_STALE');
    assert.ok(staleFindings.length >= 1, JSON.stringify(stalePrior.findings));
    assert.equal(staleFindings[0].path, 'test/zz-stale-prior.test.mjs');
    assert.match(staleFindings[0].message, new RegExp(priorVersion.replace(/\./g, '\\.')));

    // Stale pre-release token in a stable version user doc is rejected.
    const readmePath = path.join(futureRoot, 'README.md');
    const originalReadme = fs.readFileSync(readmePath, 'utf8');
    fs.writeFileSync(readmePath, `${originalReadme}\nSee also v1.2.0-rc.1.\n`);
    const stalePrereleaseInStable = runGuard({ root: futureRoot, runRuntime: false });
    assert.ok(codesFor(stalePrereleaseInStable).includes('VERSION_DOC_STALE'));
    fs.writeFileSync(readmePath, originalReadme);
  } finally {
    fs.rmSync(futureRoot, { recursive: true, force: true });
  }
});

test('guard accepts valid pre-release version tokens and rejects stale tokens', () => {
  const prereleaseVersion = '1.2.0-rc.1';
  const prereleaseRoot = createMinimalGenericRoot(prereleaseVersion, {
    priorChangelogVersions: [['1', '1', '0'].join('.')],
  });
  try {
    const readmePath = path.join(prereleaseRoot, 'README.md');
    const validReadme = [
      '# Docs',
      '',
      `Current version v${prereleaseVersion}.`,
      `Tarball URL: https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v${prereleaseVersion}.tar.gz`,
      '',
    ].join('\n');
    fs.writeFileSync(readmePath, validReadme);

    const pass = runGuard({ root: prereleaseRoot, runRuntime: false });
    assert.equal(pass.ok, true, JSON.stringify(pass.findings));
    assert.equal(pass.version, prereleaseVersion);

    // Stale stable token in user doc fails with VERSION_DOC_STALE.
    fs.writeFileSync(readmePath, `${validReadme}Previous release v1.2.0.\n`);
    const staleStable = runGuard({ root: prereleaseRoot, runRuntime: false });
    assert.equal(staleStable.ok, false);
    assert.ok(
      staleStable.findings.some((finding) => finding.code === 'VERSION_DOC_STALE' && finding.path === 'README.md'),
      JSON.stringify(staleStable.findings),
    );

    // Stale pre-release token in user doc fails with VERSION_DOC_STALE.
    fs.writeFileSync(readmePath, `${validReadme}Previous candidate v1.2.0-rc.0.\n`);
    const stalePrerelease = runGuard({ root: prereleaseRoot, runRuntime: false });
    assert.equal(stalePrerelease.ok, false);
    assert.ok(
      stalePrerelease.findings.some((finding) => finding.code === 'VERSION_DOC_STALE' && finding.path === 'README.md'),
      JSON.stringify(stalePrerelease.findings),
    );

    fs.writeFileSync(readmePath, validReadme);
  } finally {
    fs.rmSync(prereleaseRoot, { recursive: true, force: true });
  }
});

test('version-consistency-guard shares validator with release-docs and has no hardcoded prior-version regex', () => {
  const source = fs.readFileSync(GUARD_PATH, 'utf8');
  assert.equal(source.includes('RELEASE_NOTE_CONTRACTS'), false);
  assert.equal(source.includes('STALE_TEST_LITERAL'), false);
  assert.match(source, /from '\.\/lib\/release-notes-validator\.mjs'/);
  const matches = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(matches.length > 0);
  assert.ok(
    matches.every(
      (specifier) =>
        specifier.startsWith('node:') ||
        specifier === './lib/guard-cli.mjs' ||
        specifier === './lib/release-notes-validator.mjs' ||
        specifier === '../src/internal/utils.mjs',
    ),
  );
  const utilsSource = fs.readFileSync(path.join(REPO_ROOT, 'src/internal/utils.mjs'), 'utf8');
  const utilsSpecs = [...utilsSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(utilsSpecs.length > 0);
  assert.ok(utilsSpecs.every((specifier) => specifier.startsWith('node:')));
});

test('static checks emit every stable VERSION_* finding', () => {
  const packagePath = path.join(fixtureRoot, 'package.json');
  const originalPackage = fs.readFileSync(packagePath, 'utf8');
  try {
    fs.writeFileSync(packagePath, '{');
    assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_PACKAGE_INVALID'));
  } finally {
    fs.writeFileSync(packagePath, originalPackage);
  }
  withText(
    'package.json',
    (text) => {
      const pkg = JSON.parse(text);
      pkg.version = 'not-semver';
      return JSON.stringify(pkg);
    },
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_PACKAGE_INVALID'));
    },
  );
  withText(
    'package-lock.json',
    (text) => {
      const lock = JSON.parse(text);
      lock.version = '9.9.9';
      lock.packages[''].version = '9.9.9';
      return JSON.stringify(lock);
    },
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_LOCKFILE_MISMATCH'));
    },
  );
  withText(
    'package-lock.json',
    () => '{',
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_LOCKFILE_INVALID'));
    },
  );
  withText(
    'src/mcp-server.mjs',
    (text) => text.replace(`'${VERSION}'`, "'9.9.9'"),
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_MCP_MISMATCH'));
    },
  );
  withText(
    'src/mcp-server.mjs',
    (text) => text.replace(/export const MCP_SERVER_VERSION = '[^']+';\n/, ''),
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_MCP_LITERAL_MISSING'));
    },
  );
  withText(
    'src/adapters/webhook.mjs',
    (text) => text.replace(`agent-lark-ui/\${readPackageVersion({ packageRoot })}`, 'static-agent'),
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_UA_NOT_DYNAMIC'));
    },
  );
  withText(
    'src/hardcoded-ua.mjs',
    () => "export const ua = 'agent-lark-ui/1.2.3';\n",
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_UA_NOT_DYNAMIC'));
    },
  );
  withText(
    'CHANGELOG.md',
    (text) => text.replace('## Unreleased', '## On Hold'),
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_CHANGELOG_MISSING'));
    },
  );
  withText(
    'CHANGELOG.md',
    (text) => text.replace(/\bWhy\b/g, 'Reason'),
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_CHANGELOG_MISSING'));
    },
  );
  const notesPath = path.join(fixtureRoot, 'docs', 'releases', `v${VERSION}.md`);
  const notesBackup = path.join(fixtureRoot, 'docs', 'releases', `v${VERSION}.md.bak`);
  fs.renameSync(notesPath, notesBackup);
  try {
    assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_RELEASE_NOTES_MISSING'));
  } finally {
    fs.renameSync(notesBackup, notesPath);
  }
  withText(
    'README.md',
    (text) => text.split(`v${VERSION}`).join(OTHER_OLD_TOKEN),
    () => {
      assert.ok(codesFor(runGuard({ root: fixtureRoot, runRuntime: false })).includes('VERSION_DOC_STALE'));
    },
  );
  withText(
    'test/zz-stale-literal.test.mjs',
    () => `export const fixture = '${STALE_LITERAL}';\n`,
    () => {
      const result = runGuard({ root: fixtureRoot, runRuntime: false });
      const stale = result.findings.filter((finding) => finding.code === 'VERSION_TEST_LITERAL_STALE');
      assert.ok(stale.length >= 1);
      assert.equal(stale[0].path, 'test/zz-stale-literal.test.mjs');
      assert.equal(stale[0].line, 1);
    },
  );
});

test(`release notes current v${VERSION} provenance and sections fail closed`, () => {
  const notesRel = `docs/releases/v${VERSION}.md`;
  const tokens =
    VERSION === '1.1.0'
      ? ['ca42b10c2477cd6148187adc920639ce1b512915', 'v1.0.0', 'PR #54']
      : [
          '478f21394078b4e7cf856a59b7ea1777e9f811ef',
          'ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead',
          '2453be2e38435d1611daec7ff0c84590404a71ae',
          `v${STALE_LITERAL}`,
        ];
  for (const token of tokens) {
    withText(
      notesRel,
      (text) => text.split(token).join('x'.repeat(token.length)),
      () => {
        const result = runGuard({ root: fixtureRoot, runRuntime: false });
        const findings = result.findings.filter(
          (finding) => finding.code === 'VERSION_RELEASE_NOTES_MISSING' && finding.path === notesRel,
        );
        assert.ok(findings.length >= 1, `missing current-release provenance token not rejected: ${token}`);
      },
    );
  }
  withText(
    notesRel,
    (text) => text.replace(`# agent-lark-ui v${VERSION}`, `# agent-lark-ui v${VERSION}-rc.1`),
    () => {
      const result = runGuard({ root: fixtureRoot, runRuntime: false });
      assert.ok(
        result.findings.some(
          (finding) => finding.code === 'VERSION_RELEASE_NOTES_MISSING' && finding.path === notesRel,
        ),
        'semver-suffixed release-note title must be rejected',
      );
    },
  );
  const heading = VERSION === '1.1.0' ? '## Evidence matrix' : '## C1–C10 evidence matrix';
  withText(
    notesRel,
    (text) => text.replace(heading, '## Replaced heading'),
    () => {
      const result = runGuard({ root: fixtureRoot, runRuntime: false });
      assert.ok(
        result.findings.some(
          (finding) => finding.code === 'VERSION_RELEASE_NOTES_MISSING' && finding.path === notesRel,
        ),
      );
    },
  );
});

test('release notes historical 1.0.0 provenance contract remains enforced', () => {
  const notesRel = 'docs/releases/v1.0.0.md';
  const tokens = [
    '478f21394078b4e7cf856a59b7ea1777e9f811ef',
    'ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead',
    '2453be2e38435d1611daec7ff0c84590404a71ae',
    `v${STALE_LITERAL}`,
  ];
  for (const token of tokens) {
    withText(
      notesRel,
      (text) => text.split(token).join('x'.repeat(token.length)),
      () => {
        const result = runGuard({ root: fixtureRoot, runRuntime: false, expectedVersion: '1.0.0' });
        const findings = result.findings.filter(
          (finding) => finding.code === 'VERSION_RELEASE_NOTES_MISSING' && finding.path === notesRel,
        );
        assert.ok(findings.length >= 1, `missing historical provenance token not rejected: ${token}`);
      },
    );
  }
});

test('runtime checks cover all 7 bins and MCP initialize with mock spawn', () => {
  const passing = mockSpawn();
  const result = runGuard({ root: fixtureRoot, runRuntime: true, spawn: /** @type {any} */ (passing.spawn) });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.equal(passing.calls.length, 15);
  const binMismatch = mockSpawn({ binVersion: '9.9.9' });
  const wrongBin = runGuard({ root: fixtureRoot, runRuntime: true, spawn: /** @type {any} */ (binMismatch.spawn) });
  assert.ok(codesFor(wrongBin).includes('VERSION_BIN_MISMATCH'));
  const mcpMismatch = mockSpawn({ mcpVersion: '9.9.9' });
  const wrongMcp = runGuard({ root: fixtureRoot, runRuntime: true, spawn: /** @type {any} */ (mcpMismatch.spawn) });
  assert.ok(codesFor(wrongMcp).includes('VERSION_MCP_INIT_MISMATCH'));
  const mcpName = mockSpawn({ mcpName: 'wrong-name' });
  const wrongName = runGuard({ root: fixtureRoot, runRuntime: true, spawn: /** @type {any} */ (mcpName.spawn) });
  assert.ok(codesFor(wrongName).includes('VERSION_MCP_INIT_MISMATCH'));
});

test('CLI supports --json, --help and exit codes 0/1/2', () => {
  const help = spawnSync(process.execPath, [GUARD_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const ok = spawnSync(process.execPath, [GUARD_PATH, '--root', fixtureRoot, '--skip-runtime', '--json'], {
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stderr);
  const payload = JSON.parse(ok.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.version, VERSION);
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-version-bad-'));
  try {
    fs.writeFileSync(path.join(badRoot, 'package.json'), '{}');
    const failed = spawnSync(process.execPath, [GUARD_PATH, '--root', badRoot, '--skip-runtime', '--json'], {
      encoding: 'utf8',
    });
    assert.equal(failed.status, 1);
    const failedPayload = JSON.parse(failed.stdout);
    assert.equal(failedPayload.ok, false);
    assert.ok(failedPayload.findings.some((finding) => finding.code === 'VERSION_PACKAGE_INVALID'));
  } finally {
    fs.rmSync(badRoot, { recursive: true, force: true });
  }
  const usage = spawnSync(process.execPath, [GUARD_PATH, '--unknown-flag'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});
