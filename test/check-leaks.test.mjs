import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCheckLeaks } from '../scripts/check-leaks.mjs';
import { isPlaceholderSecretValue } from '../scripts/lib/secret-patterns.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHECK_LEAKS_PATH = fileURLToPath(new URL('../scripts/check-leaks.mjs', import.meta.url));

function createTempGitRepo(t, prefix = 'agent-lark-ui-check-leaks-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    // Restore permissions before cleanup in case a test chmods a file to 0o000.
    const restorePerms = (target) => {
      let entries;
      try {
        entries = fs.readdirSync(target, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(target, entry.name);
        if (entry.isDirectory()) {
          try {
            fs.chmodSync(full, 0o755);
          } catch {}
          restorePerms(full);
        } else {
          try {
            fs.chmodSync(full, 0o644);
          } catch {}
        }
      }
    };
    restorePerms(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const git = (args) => {
    const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'Test User']);
  return { dir, git };
}

function runCli(cwd, envOverrides = {}) {
  return spawnSync(process.execPath, [CHECK_LEAKS_PATH], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
}

test('secret-patterns.mjs has zero dependencies and all five guards import from it', () => {
  const patternsPath = path.join(REPO_ROOT, 'scripts/lib/secret-patterns.mjs');
  const patternsSource = fs.readFileSync(patternsPath, 'utf8');
  const patternImports = [...patternsSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(patternImports, []);
  assert.equal(/\brequire\s*\(/.test(patternsSource), false);

  const guards = [
    ['scripts/check-leaks.mjs', './lib/secret-patterns.mjs'],
    ['scripts/tarball-hygiene-guard.mjs', './lib/secret-patterns.mjs'],
    ['scripts/user-docs-onboarding-guard.mjs', './lib/secret-patterns.mjs'],
    ['scripts/release-gate/checks/c9-evidence.mjs', '../../lib/secret-patterns.mjs'],
    ['scripts/release-gate/checks/release-docs.mjs', '../../lib/secret-patterns.mjs'],
  ];
  for (const [rel, expectedImport] of guards) {
    const source = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const specs = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    assert.ok(specs.includes(expectedImport), `${rel} should import ${expectedImport}`);
    // Ensure legacy marker fragments are not duplicated in individual guards.
    assert.equal(source.includes("'oc_' + '6b00'"), false, `${rel} duplicates legacy marker`);
    assert.equal(source.includes("'free' + 'cisco'"), false, `${rel} duplicates legacy marker`);
  }
});

test('fails closed with exit code 2 when GIT_DIR is invalid', () => {
  const res = runCli(REPO_ROOT, { GIT_DIR: '/nonexistent' });
  assert.equal(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  assert.match(res.stderr, /check:leaks error:/);
  assert.match(res.stderr, /git ls-files/i);
  assert.equal(res.stdout, '');
});

test('fails closed with exit code 2 when tracked file count is zero', (t) => {
  const { dir } = createTempGitRepo(t, 'agent-lark-ui-empty-repo-');
  const res = runCli(dir);
  assert.equal(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
  assert.match(res.stderr, /0 tracked files/i);
  assert.equal(res.stdout, '');
});

test('fails closed on unreadable text files and explicitly skips binary extensions and deleted unstaged paths', (t) => {
  const { dir, git } = createTempGitRepo(t, 'agent-lark-ui-unreadable-');
  fs.writeFileSync(path.join(dir, 'clean.txt'), 'hello world\n');
  fs.writeFileSync(path.join(dir, 'deleted.txt'), 'will be deleted unstaged\n');
  fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  fs.writeFileSync(path.join(dir, 'secret-unreadable.txt'), 'cannot read me\n');
  git(['add', 'clean.txt', 'deleted.txt', 'logo.png', 'secret-unreadable.txt']);

  // Delete unstaged path: must be skipped cleanly without failing.
  fs.unlinkSync(path.join(dir, 'deleted.txt'));

  // Verify clean pass before making secret-unreadable.txt unreadable.
  const cleanRes = runCli(dir);
  assert.equal(cleanRes.status, 0, cleanRes.stderr);

  // Make file unreadable (skip chmod assertion only if running as root UID 0).
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.chmodSync(path.join(dir, 'secret-unreadable.txt'), 0o000);
    const res = runCli(dir);
    assert.equal(res.status, 2, `expected exit 2, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stderr, /secret-unreadable\.txt/);
    assert.match(res.stderr, /read error/i);
  }
});

test('detects generic Feishu IDs, bearer tokens, secret assignments, webhook URLs, private keys, and cross-platform home paths', (t) => {
  const { dir, git } = createTempGitRepo(t, 'agent-lark-ui-secrets-');

  // All test strings are composed from fragments so this test file stays leak-free.
  const cases = [
    { rule: 'feishu_app_id', line: `app=${'cl' + 'i_' + 'a1b2c3d4e5f60708'}` },
    { rule: 'feishu_chat_id', line: `chat=${'o' + 'c_' + '0123456789abcdef0123'}` },
    { rule: 'feishu_user_id', line: `user=${'o' + 'u_' + 'fedcba9876543210fedc'}` },
    { rule: 'feishu_message_id', line: `msg=${'o' + 'm_' + '112233445566778899aa'}` },
    { rule: 'bearer_token', line: `Authorization: ${'Bea' + 'rer'} ${'Tok9876543210abcdefghijk'}` },
    { rule: 'secret_assignment', line: `${'LA' + 'RK_APP_SECRET'}=${'k9m2p5q8r1s4t7v0w3x6'}` },
    { rule: 'secret_assignment', line: `${'FEI' + 'SHU_APP_SECRET'}: '${'z8y7x6w5v4u3t2s1r0q9'}'` },
    { rule: 'secret_assignment', line: `${'AP' + 'P_SECRET'}=${'a1b2c3d4e5f6g7h8i9j0'}` },
    {
      rule: 'feishu_webhook_url',
      line: `hook=${'https://open.fei' + 'shu.cn/open-apis/bot/v2/ho' + 'ok/' + 'abcdef1234567890'}`,
    },
    { rule: 'pem_private_key', line: `${'-----BEG' + 'IN RSA PRI' + 'VATE KEY-----'}` },
    { rule: 'macos_home_path', line: `path=${'/Us' + 'ers/alice/project'}` },
    { rule: 'linux_home_path', line: `path=${'/ho' + 'me/alice/project'}` },
    { rule: 'linux_home_path', line: `root=${'/ro' + 'ot/.ssh/id_ed25519'}` },
    { rule: 'windows_home_path', line: `win=${'C:\\Us' + 'ers\\alice\\Desktop'}` },
  ];

  // Track a clean file and put half the leaks in a tracked file, half in an untracked file.
  const trackedLines =
    cases
      .slice(0, 7)
      .map((entry) => entry.line)
      .join('\n') + '\n';
  const untrackedLines =
    cases
      .slice(7)
      .map((entry) => entry.line)
      .join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'tracked.txt'), trackedLines);
  git(['add', 'tracked.txt']);
  fs.writeFileSync(path.join(dir, 'untracked.txt'), untrackedLines);

  const res = runCli(dir);
  assert.equal(res.status, 1, `expected exit 1, got ${res.status}; stderr=${res.stderr}`);
  for (const entry of cases) {
    assert.ok(res.stderr.includes(`[${entry.rule}]`), `expected rule [${entry.rule}] in stderr:\n${res.stderr}`);
  }
  assert.match(res.stderr, /tracked\.txt:1 \[feishu_app_id\]/);
  assert.match(res.stderr, /untracked\.txt:1 \[secret_assignment\]/);
});

test('allows intentional placeholders in .env.example while flagging real values', (t) => {
  assert.equal(isPlaceholderSecretValue('your_app_secret_here'), true);
  assert.equal(isPlaceholderSecretValue('xxxxxxxxxxxxxxxx'), true);
  assert.equal(isPlaceholderSecretValue('example_secret_token'), true);
  assert.equal(isPlaceholderSecretValue('k9m2p5q8r1s4t7v0w3x6'), false);

  const { dir, git } = createTempGitRepo(t, 'agent-lark-ui-placeholders-');
  const envExample = [
    `${'LA' + 'RK_APP_ID'}=cli_xxxxxxxxxxxxxxxx`,
    `${'LA' + 'RK_APP_SECRET'}=your_app_secret_here`,
    `${'FEI' + 'SHU_APP_SECRET'}=xxxxxxxxxxxxxxxxxxxx`,
    'ALLOWED_CHAT_IDS=oc_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, '.env.example'), envExample);
  git(['add', '.env.example']);

  const res = runCli(dir);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /0 findings/);
});

test('self-scan on the repository root passes cleanly with zero findings', () => {
  const result = runCheckLeaks({ cwd: REPO_ROOT });
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.equal(result.readErrors.length, 0);
  assert.equal(result.findings.length, 0);
  assert.ok(result.trackedCount > 0);
  assert.ok(result.filesScanned > 0);

  const cli = runCli(REPO_ROOT);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /check:leaks passed:/);
});
