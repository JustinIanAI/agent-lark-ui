import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  UsageError,
  executeGuardCli,
  isEntrypoint,
  parseGuardArgs,
  runGuardCli,
} from '../scripts/lib/guard-cli.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_SCRIPTS = [
  'scripts/docs-link-guard.mjs',
  'scripts/tarball-hygiene-guard.mjs',
  'scripts/user-docs-onboarding-guard.mjs',
  'scripts/version-consistency-guard.mjs',
];

function createBufferStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
    },
    read() {
      return text;
    },
  };
}

test('guard-cli.mjs imports only node:fs and node:path', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/guard-cli.mjs'), 'utf8');
  const specs = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(specs.sort(), ['node:fs', 'node:path']);
  assert.equal(/\brequire\s*\(/.test(source), false);
});

test('parseGuardArgs handles --root= values containing = and rejects empty --root values', () => {
  const withEq = parseGuardArgs(['--root=/tmp/dir=with=equals', '--json'], {
    defaultRoot: '/default',
  });
  assert.equal(withEq.root, '/tmp/dir=with=equals');
  assert.equal(withEq.json, true);
  assert.equal(withEq.help, false);

  const separate = parseGuardArgs(['--root', '/tmp/a=b', '-h'], { defaultRoot: '/default' });
  assert.equal(separate.root, '/tmp/a=b');
  assert.equal(separate.help, true);

  for (const argv of [['--root'], ['--root', ''], ['--root', '--json'], ['--root=']]) {
    assert.throws(
      () => parseGuardArgs(argv, { defaultRoot: '/default' }),
      (error) => error instanceof UsageError && error.message === '--root requires a directory argument',
      `expected UsageError for ${JSON.stringify(argv)}`,
    );
  }
});

test('parseGuardArgs supports script-specific booleanFlags and valueFlags', () => {
  const tarballOpts = parseGuardArgs(['--no-pack'], {
    defaultRoot: '/default',
    booleanFlags: { '--no-pack': { key: 'skipPack', defaultValue: false, value: true } },
  });
  assert.equal(tarballOpts.skipPack, true);

  const versionOpts = parseGuardArgs(
    ['--skip-runtime', '--expected-version=1.2.3+build=42'],
    {
      defaultRoot: '/default',
      booleanFlags: { '--skip-runtime': { key: 'runRuntime', defaultValue: true, value: false } },
      valueFlags: { '--expected-version': { key: 'expectedVersion', defaultValue: undefined } },
    },
  );
  assert.equal(versionOpts.runRuntime, false);
  assert.equal(versionOpts.expectedVersion, '1.2.3+build=42');

  for (const argv of [['--expected-version'], ['--expected-version', ''], ['--expected-version=']]) {
    assert.throws(
      () =>
        parseGuardArgs(argv, {
          defaultRoot: '/default',
          valueFlags: { '--expected-version': { key: 'expectedVersion', defaultValue: undefined } },
        }),
      (error) => error instanceof UsageError && error.message === '--expected-version requires a value',
    );
  }

  assert.throws(
    () => parseGuardArgs(['--unknown'], { defaultRoot: '/default' }),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --unknown',
  );
});

test('isEntrypoint matches realpath symlinks and rejects non-matching paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-guard-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'script.mjs');
  const link = path.join(dir, 'link.mjs');
  fs.writeFileSync(target, '// script\n');
  fs.symlinkSync(target, link);

  assert.equal(isEntrypoint(target, target), true);
  assert.equal(isEntrypoint(target, link), true);
  assert.equal(isEntrypoint(target, path.join(dir, 'other.mjs')), false);
  assert.equal(isEntrypoint(target, undefined), false);
});

test('executeGuardCli and runGuardCli handle help, pass, fail, json, and usage errors', () => {
  const runCase = (argv, ok = true) => {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    let exitCode = null;
    const code = executeGuardCli({
      name: 'sample-guard',
      defaultRoot: '/repo',
      usage: 'Usage: sample\n',
      run: (opts) => ({ ok, root: opts.root, findings: ok ? [] : [{ code: 'ERR' }] }),
      formatHuman: (res) => (res.ok ? 'sample-guard: OK\n' : 'sample-guard: 1 finding(s)\n'),
      argv,
      stdout,
      stderr,
      setExitCode: (value) => {
        exitCode = value;
      },
    });
    return { code, exitCode, stdout: stdout.read(), stderr: stderr.read() };
  };

  const help = runCase(['--help']);
  assert.equal(help.code, 0);
  assert.equal(help.exitCode, 0);
  assert.equal(help.stdout, 'Usage: sample\n');

  const okHuman = runCase([]);
  assert.equal(okHuman.code, 0);
  assert.equal(okHuman.stdout, 'sample-guard: OK\n');

  const failJson = runCase(['--json', '--root=/a=b'], false);
  assert.equal(failJson.code, 1);
  assert.deepEqual(JSON.parse(failJson.stdout), {
    ok: false,
    root: '/a=b',
    findings: [{ code: 'ERR' }],
  });

  const badArg = runCase(['--root', '']);
  assert.equal(badArg.code, 2);
  assert.equal(badArg.stderr, 'sample-guard: --root requires a directory argument\n');

  assert.equal(
    runGuardCli({
      name: 'sample-guard',
      scriptPath: '/a/script.mjs',
      entryPath: '/b/other.mjs',
      defaultRoot: '/repo',
      usage: 'Usage\n',
      run: () => ({ ok: true }),
      formatHuman: () => 'ok\n',
    }),
    false,
  );
});

test('all four guard CLIs reject empty --root and preserve --root= paths containing =', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-root=eq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Clean\n');

  for (const rel of GUARD_SCRIPTS) {
    const scriptPath = path.join(REPO_ROOT, rel);
    for (const badArgs of [['--root', ''], ['--root=']]) {
      const res = spawnSync(process.execPath, [scriptPath, ...badArgs], { encoding: 'utf8' });
      assert.equal(res.status, 2, `${rel} ${JSON.stringify(badArgs)} expected exit 2`);
      assert.match(res.stderr, /--root requires a directory argument/, `${rel} stderr`);
    }
  }

  const docsRes = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/docs-link-guard.mjs'), `--root=${dir}`, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(docsRes.status, 0, docsRes.stderr);
  assert.equal(JSON.parse(docsRes.stdout).root, path.resolve(dir));
});
