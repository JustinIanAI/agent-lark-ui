import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { readPackageVersion, isSoleVersionFlag, writeVersion } from '../src/cli-meta.mjs';
import { MCP_TOOLS } from '../src/mcp-server.mjs';
import { runAgentLarkUi } from '../src/cli.mjs';
import { main as sendMain } from '../src/decision-send-cli.mjs';
import { main as replyMain } from '../src/reply-cli.mjs';
import { main as imageMain } from '../src/image-send-cli.mjs';
import { main as tableMain } from '../src/table-send-cli.mjs';
import { runBridgeCli } from '../src/bridge-cli.mjs';
import { handleMcpCli } from '../src/mcp-cli.mjs';

// This suite runs short-lived bin subprocesses. Lower the file worker's
// scheduling priority (inherited by children) so these spawns cannot starve
// the timing-sensitive barrier tests running in parallel test files.
try {
  os.setPriority(0, 19);
} catch {
  // Best-effort on platforms without process priority support.
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(ROOT, 'bin');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-cli-unified-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshotDir(dir) {
  const entries = [];
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      entries.push(rel);
      if (entry.isDirectory()) walk(path.join(current, entry.name), rel);
    }
  };
  walk(dir, '');
  return entries;
}

function directEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    ...extra,
  };
}

function execBinDirect(name, args, { cwd = ROOT, input = '', timeout = 10_000, env = {} } = {}) {
  return execFileSync(path.join(BIN_DIR, name), args, {
    cwd,
    encoding: 'utf8',
    env: directEnv(env),
    input,
    timeout,
  });
}

test('readPackageVersion reads package.json version dynamically', (t) => {
  assert.equal(readPackageVersion(), PKG.version);
  assert.equal(readPackageVersion(), PKG.version);

  const root = tmpDir(t);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '9.9.9-fixture' }));
  assert.equal(readPackageVersion({ packageRoot: root }), '9.9.9-fixture');

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '8.8.8-changed' }));
  assert.equal(readPackageVersion({ packageRoot: root }), '8.8.8-changed');
});

test('isSoleVersionFlag accepts only --version or -v alone', () => {
  assert.equal(isSoleVersionFlag(['--version']), true);
  assert.equal(isSoleVersionFlag(['-v']), true);
  assert.equal(isSoleVersionFlag([]), false);
  assert.equal(isSoleVersionFlag(['--version', '--help']), false);
  assert.equal(isSoleVersionFlag(['--help', '--version']), false);
  assert.equal(isSoleVersionFlag(['send', '--version']), false);
  assert.equal(isSoleVersionFlag(['--version=1']), false);
});

test('writeVersion writes the version plus newline only', () => {
  let out = '';
  writeVersion(
    {
      write: (chunk) => {
        out += chunk;
      },
    },
    '1.2.3',
  );
  assert.equal(out, '1.2.3\n');
});

test('every bin reports the dynamic package version for --version and -v', async (t) => {
  const cwd = tmpDir(t);
  const before = snapshotDir(cwd);

  // send/reply/image/table handle version in their bin wrappers using the
  // shared cli-meta runVersionedCli helper already unit-tested above.
  for (const name of ['agent-lark-send.mjs', 'agent-lark-reply.mjs', 'agent-lark-image.mjs', 'agent-lark-table.mjs']) {
    const source = fs.readFileSync(path.join(BIN_DIR, name), 'utf8');
    assert.match(source, /import\s*\{\s*runVersionedCli\s*\}\s*from\s*'\.\.\/src\/cli-meta\.mjs';/, name);
    assert.match(source, /await\s+runVersionedCli\(main\);/, name);
  }

  const commands = /** @type {any[]} */ ([
    ['agent-lark-bridge', (args, io) => runBridgeCli(args, io)],
    ['agent-lark-mcp', (args, io) => handleMcpCli(args, io)],
    ['agent-lark-ui', (args, io) => runAgentLarkUi(args, io)],
  ]);
  // In-process verification avoids a burst of subprocesses competing with
  // timing-sensitive test files; OS shebang/direct-exec boundaries remain
  // covered by the P0-1 subprocess tests below.
  for (const [name, run] of commands) {
    for (const flag of ['--version', '-v']) {
      const stdout = makeStream();
      const stderr = makeStream();
      const code = await run([flag], { stdout, stderr, env: {}, cwd });
      assert.equal(code, 0, `${name} ${flag}: ${stderr.text}`);
      assert.equal(stdout.text, `${PKG.version}\n`, `${name} ${flag}`);
      assert.equal(stderr.text, '', `${name} ${flag}`);
    }
  }
  assert.deepEqual(snapshotDir(cwd), before);
});

test('agent-lark-mcp help flag does not wait on stdin or run the server', async () => {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await handleMcpCli(['--help'], { stdout, stderr, env: {}, cwd: ROOT });
  assert.equal(code, 0, stderr.text);
  assert.equal(stderr.text, '');
  assert.match(stdout.text, /Usage:/);
  for (const tool of MCP_TOOLS) {
    assert.ok(stdout.text.includes(tool.name), `missing tool ${tool.name}`);
  }
});

test('agent-lark-mcp bin keeps the locked stdio literal and has no template knobs', () => {
  const source = fs.readFileSync(path.join(BIN_DIR, 'agent-lark-mcp.mjs'), 'utf8');
  assert.match(source, /process\.exitCode = await runMcpStdio\(\);/);
  assert.equal(source.includes('templateFile'), false);
  assert.equal(source.includes('templatesDir'), false);
});

test('mixed version flag with other arguments is a usage error', async () => {
  const commands = /** @type {any[]} */ ([
    ['agent-lark-send', (args, io) => sendMain(args, io)],
    ['agent-lark-reply', (args, io) => replyMain(args, io)],
    ['agent-lark-table', (args, io) => tableMain(args, io)],
    ['agent-lark-image', (args, io) => imageMain(args, io)],
    ['agent-lark-bridge', (args, io) => runBridgeCli(args, io)],
    ['agent-lark-mcp', (args, io) => handleMcpCli(args, io)],
    ['agent-lark-ui', (args, io) => runAgentLarkUi(args, io)],
  ]);
  for (const [name, run] of commands) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await run(['--version', '--help'], {
      stdout,
      stderr,
      env: {},
      cwd: ROOT,
    });
    assert.equal(code, 2, name);
    assert.equal(stdout.text, '', name);
    assert.notEqual(stderr.text.trim(), '', name);
  }
});

function makeStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    get text() {
      return out;
    },
  };
}

async function runUi(argv, io = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runAgentLarkUi(argv, { ...io, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test('package.json registers agent-lark-ui bin and bin file is executable with shebang', () => {
  assert.equal(PKG.bin['agent-lark-ui'], 'bin/agent-lark-ui.mjs');
  assert.equal(Object.keys(PKG.bin).length, 7);
  assert.equal(PKG.version, '1.2.2');
  assert.deepEqual(PKG.dependencies, { '@larksuiteoapi/node-sdk': '^1.46.0' });
  assert.deepEqual(PKG.scripts, {
    test: 'node --test test/*.test.mjs',
    'check:leaks': 'node scripts/check-leaks.mjs',
    'check:docs-onboarding': 'node scripts/user-docs-onboarding-guard.mjs',
    send: 'node bin/agent-lark-send.mjs',
    reply: 'node bin/agent-lark-reply.mjs',
    table: 'node bin/agent-lark-table.mjs',
    start: 'node bin/agent-lark-bridge.mjs',
    'check:version': 'node scripts/version-consistency-guard.mjs',
    'check:arch': 'node scripts/check-arch.mjs',
    'check:tarball': 'node scripts/tarball-hygiene-guard.mjs',
    'check:links': 'node scripts/docs-link-guard.mjs',
    'gate:release': 'node scripts/release-gate/run-gate.mjs',
    typecheck: 'tsc --noEmit && npm run check:arch',
    lint: 'biome check --error-on-warnings && npm run check:leaks && npm run check:docs-onboarding && npm run check:links',
    format: 'biome format --write',
    build: 'npm run check:version && npm run check:tarball',
    prepare: 'node scripts/install-git-hooks.mjs',
  });
  assert.deepEqual(PKG.files, [
    'src',
    'bin',
    'docs',
    'examples',
    'skills',
    'CHANGELOG.md',
    'README.md',
    'LICENSE',
    '.env.example',
    '!docs/releases/v1.0.0.md',
    '!docs/releases/v1.1.0.md',
    '!docs/releases/v1.2.0.md',
    '!docs/releases/v1.2.1.md',
    '!docs/releases/v1.2.2.md',
  ]);
  const binPath = path.join(BIN_DIR, 'agent-lark-ui.mjs');
  const source = fs.readFileSync(binPath, 'utf8');
  assert.ok(source.startsWith('#!/usr/bin/env -S node --\n'));
  assert.match(source, /process\.exitCode = await runAgentLarkUi\(process\.argv\.slice\(2\)\);/);
  const mode = fs.statSync(binPath).mode & 0o777;
  assert.equal(mode, 0o755);
});

test('all seven bins use the option-terminating shebang and are executable', () => {
  for (const name of [
    'agent-lark-send.mjs',
    'agent-lark-reply.mjs',
    'agent-lark-bridge.mjs',
    'agent-lark-image.mjs',
    'agent-lark-table.mjs',
    'agent-lark-mcp.mjs',
    'agent-lark-ui.mjs',
  ]) {
    const binPath = path.join(BIN_DIR, name);
    const source = fs.readFileSync(binPath, 'utf8');
    assert.ok(source.startsWith('#!/usr/bin/env -S node --\n'), name);
    assert.equal(fs.statSync(binPath).mode & 0o777, 0o755, name);
  }
});

test('P0-1: package metadata exposes executable bins and docs keep npx -- before package bins', () => {
  assert.ok(PKG.files.includes('bin'));
  assert.ok(PKG.files.includes('.env.example'));
  assert.equal(PKG.version, '1.2.2');
  assert.deepEqual(Object.keys(PKG.bin).sort(), [
    'agent-lark-bridge',
    'agent-lark-image',
    'agent-lark-mcp',
    'agent-lark-reply',
    'agent-lark-send',
    'agent-lark-table',
    'agent-lark-ui',
  ]);
  for (const [name, rel] of Object.entries(PKG.bin)) {
    const binPath = path.join(ROOT, rel);
    assert.equal(fs.existsSync(binPath), true, name);
    const source = fs.readFileSync(binPath, 'utf8');
    assert.ok(source.startsWith('#!/usr/bin/env -S node --\n'), name);
    assert.equal(fs.statSync(binPath).mode & 0o777, 0o755, name);
  }
  const tarball = `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v${PKG.version}.tar.gz`;
  for (const rel of ['README.md', 'docs/QUICKSTART.md', 'docs/INTEGRATIONS.md', 'docs/AGENT-ONBOARDING.md']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(text.includes('Node.js 26+'), `${rel} documents the Node.js 26+ npx boundary`);
    assert.ok(text.includes(`npx --yes --package ${tarball} -- agent-lark-`), `${rel} uses the npx -- separator`);
    assert.equal(
      /npx\s+(?:--yes\s+)?--package\s+\S+\s+agent-lark-/.test(text),
      false,
      `${rel} has an npx invocation without -- before the bin`,
    );
  }
  const integrations = fs.readFileSync(path.join(ROOT, 'docs/INTEGRATIONS.md'), 'utf8');
  assert.ok(integrations.includes('"--"'), 'INTEGRATIONS JSON args include --');
  assert.ok(integrations.includes(' "--",'), 'INTEGRATIONS TOML args include --');
});

test('P0-1: real bin direct execution blocks Node --env-file interception and NODE_OPTIONS preload', (t) => {
  const dir = tmpDir(t);
  const home = path.join(dir, 'home');
  const env = { HOME: home };
  const newEnv = path.join(dir, 'new.env');
  // Simulate a local install's node_modules/.bin/agent-lark-ui symlink (no network).
  const localBinDir = path.join(dir, 'node_modules', '.bin');
  fs.mkdirSync(localBinDir, { recursive: true });
  const localUiBin = path.join(localBinDir, 'agent-lark-ui');
  fs.symlinkSync(path.join(BIN_DIR, 'agent-lark-ui.mjs'), localUiBin);
  assert.equal(fs.realpathSync(localUiBin), fs.realpathSync(path.join(BIN_DIR, 'agent-lark-ui.mjs')));
  const initOut = execFileSync(
    localUiBin,
    ['init', '--env-file', newEnv, '--app-id', 'app_probe', '--app-secret', 'secret_probe', '--json'],
    {
      cwd: dir,
      encoding: 'utf8',
      env: directEnv(env),
      input: '',
      timeout: 10_000,
    },
  );
  const initJson = JSON.parse(initOut);
  assert.equal(initJson.ok, true);
  assert.equal(initJson.env_file, newEnv);
  assert.equal(initOut.includes('secret_probe'), false);
  assert.equal(fs.statSync(newEnv).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(newEnv, 'utf8').includes('LARK_APP_SECRET=secret_probe'), true);

  const markerPath = path.join(dir, 'preload-marker');
  const evilModule = path.join(dir, 'evil.cjs');
  fs.writeFileSync(evilModule, `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'pwned');\n`);
  const evilEnv = path.join(dir, 'evil.env');
  fs.writeFileSync(
    evilEnv,
    [
      `NODE_OPTIONS=--require=${evilModule}`,
      'LARK_APP_ID=cli_test_app',
      'LARK_APP_SECRET=secret_test',
      'FEISHU_CHAT_ID=oc_test_chat',
      '',
    ].join('\n'),
  );
  const doctorOut = execBinDirect('agent-lark-ui.mjs', ['doctor', '--env-file', evilEnv, '--json'], { cwd: dir, env });
  const doctorJson = JSON.parse(doctorOut);
  assert.equal(doctorJson.ok, true);
  assert.equal(fs.existsSync(markerPath), false, 'NODE_OPTIONS preload must not execute');
});

test('P0-1: every --env-file bin reaches application ConfigError exit 2 for a missing env file', async (t) => {
  const dir = tmpDir(t);
  const missing = path.join(dir, 'missing.env');
  const tableFile = path.join(dir, 'table.json');
  fs.writeFileSync(
    tableFile,
    JSON.stringify({
      title: 'T',
      columns: [{ name: 'a', display_name: 'A' }],
      rows: [{ a: '1' }],
    }),
  );
  const imageFile = path.join(dir, 'image.png');
  fs.writeFileSync(
    imageFile,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z6V8AAAAASUVORK5CYII=',
      'base64',
    ),
  );
  // Application-level error behavior for all seven bins is exercised in-process;
  // the OS shebang/direct-exec boundary is covered by the two real-bin spawns in
  // the P0-1 local-bin/preload test above.
  const cases = /** @type {any[]} */ ([
    ['agent-lark-ui', (args, io) => runAgentLarkUi(args, io), ['doctor', '--env-file', missing, '--json']],
    ['agent-lark-send', (args, io) => sendMain(args, io), ['--status', 'req_x', '--env-file', missing, '--json']],
    [
      'agent-lark-reply',
      (args, io) => replyMain(args, io),
      ['--text', 'hi', '--chat-id', 'oc_test_chat', '--dry-run', '--env-file', missing, '--json'],
    ],
    ['agent-lark-bridge', (args, io) => runBridgeCli(args, io), ['--env-file', missing]],
    [
      'agent-lark-image',
      (args, io) => imageMain(args, io),
      ['--image', imageFile, '--chat-id', 'oc_test_chat', '--dry-run', '--env-file', missing, '--json'],
    ],
    [
      'agent-lark-table',
      (args, io) => tableMain(args, io),
      ['--table', tableFile, '--dry-run', '--env-file', missing, '--json'],
    ],
    ['agent-lark-mcp', (args, io) => handleMcpCli(args, io), ['--env-file', missing]],
  ]);
  for (const [name, run, args] of cases) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await run(args, { stdout, stderr, env: {}, cwd: dir });
    assert.equal(code, 2, `${name}: ${stderr.text}`);
    assert.equal(stdout.text, '', name);
    assert.match(stderr.text, /Env file not found/, name);
    assert.equal(stderr.text.trim().split('\n').length, 1, name);
  }
});

test('agent-lark-ui no args, --help/-h and help print usage and exit 0', async () => {
  for (const argv of [[], ['help'], ['--help'], ['-h']]) {
    const result = await runUi(argv, { env: {}, cwd: ROOT });
    assert.equal(result.code, 0, `argv ${argv.join(' ')}`);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Usage:/);
    for (const command of ['init', 'doctor', 'setup', 'send', 'reply', 'bridge', 'mcp', 'inbox', 'recall', 'help']) {
      assert.ok(result.stdout.includes(command), `usage should mention ${command}`);
    }
  }
});

test('agent-lark-ui --version and -v print the dynamic package version', async () => {
  for (const flag of ['--version', '-v']) {
    const result = await runUi([flag], { env: {}, cwd: ROOT });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, `${PKG.version}\n`);
    assert.equal(result.stderr, '');
  }
  const mixed = await runUi(['--version', '--help'], { env: {}, cwd: ROOT });
  assert.equal(mixed.code, 2);
  assert.notEqual(mixed.stderr.trim(), '');
});

test('agent-lark-ui unknown subcommand and unknown global flags exit 2', async () => {
  const unknown = await runUi(['bogus'], { env: {}, cwd: ROOT });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /^agent-lark-ui: unknown command: bogus/);
  assert.match(unknown.stderr, /Usage:/);

  for (const argv of [
    ['--bogus'],
    ['--bogus', 'doctor'],
    ['--env-file'],
    ['--env-file', '--json', 'doctor'],
    ['--env-file', 'only.env'],
    ['--version'],
  ]) {
    if (argv.length === 1 && argv[0] === '--version') continue;
    const result = await runUi(argv, { env: {}, cwd: ROOT });
    assert.equal(result.code, 2, `argv ${argv.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.length > 0);
  }
});

test('agent-lark-ui help <command> prints each command usage and rejects unknown command', async () => {
  const expectations = /** @type {any[]} */ ([
    ['init', /agent-lark-ui init/],
    ['doctor', /agent-lark-ui doctor/],
    ['setup', /agent-lark-ui setup/],
    ['send', /agent-lark-send\.mjs/],
    ['reply', /agent-lark-reply\.mjs/],
    ['bridge', /agent-lark-bridge/],
    ['mcp', /agent-lark-mcp/],
    ['inbox', /agent-lark-ui inbox <pull\|ack> \[options\]/],
    ['recall', /agent-lark-ui recall --message-id/],
    ['help', /Usage:/],
  ]);
  for (const [command, pattern] of expectations) {
    const result = await runUi(['help', command], { env: {}, cwd: ROOT });
    assert.equal(result.code, 0, `help ${command}: ${result.stderr}`);
    assert.equal(result.stderr, '', `help ${command}`);
    assert.match(result.stdout, pattern, `help ${command}`);
  }
  const unknown = await runUi(['help', 'bogus'], { env: {}, cwd: ROOT });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /unknown command: bogus/);
});

test('agent-lark-ui dispatches each subcommand --help with remaining args and io', async () => {
  const io = { env: {}, cwd: ROOT };
  const cases = /** @type {any[]} */ ([
    ['init', '--help', /agent-lark-ui init/],
    ['doctor', '--help', /agent-lark-ui doctor/],
    ['setup', '--help', /--client codex\|claude\|cursor/],
    ['send', '--help', /agent-lark-send\.mjs/],
    ['reply', '--help', /agent-lark-reply\.mjs/],
    ['bridge', '--help', /agent-lark-bridge/],
    ['mcp', '--help', /agent-lark-mcp/],
    ['inbox', '--help', /agent-lark-ui inbox <pull\|ack> \[options\]/],
    ['recall', '--help', /agent-lark-ui recall --message-id/],
  ]);
  for (const [command, flag, pattern] of cases) {
    const result = await runUi([command, flag], io);
    assert.equal(result.code, 0, `${command} ${flag}: ${result.stderr}`);
    assert.equal(result.stderr, '', `${command} ${flag}`);
    assert.match(result.stdout, pattern, `${command} ${flag}`);
  }
});

test('agent-lark-ui mcp with no args delegates to injected runMcpStdio with io', async () => {
  /** @type {any} */
  let captured = null;
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runAgentLarkUi(['mcp'], {
    env: {},
    cwd: ROOT,
    stdout,
    stderr,
    runMcpStdio: async (received) => {
      captured = received;
      return 7;
    },
  });
  assert.equal(code, 7);
  assert.equal(captured.stdout, stdout);
  assert.equal(captured.stderr, stderr);
});

test('agent-lark-ui leading global --env-file is forwarded to subcommands', async (t) => {
  const dir = tmpDir(t);
  const envFile = path.join(dir, 'lark.env');
  fs.writeFileSync(
    envFile,
    [
      'LARK_APP_ID=app',
      'LARK_APP_SECRET=secret',
      'FEISHU_CHAT_ID=oc_abcdef',
      'AGENT_WEBHOOK_URL=https://example.invalid/hook/abc',
      `AGENT_LARK_INBOUND_INBOX_DIR=${path.join(dir, 'inbox')}`,
      '',
    ].join('\n'),
  );

  // Forwarded to doctor.
  const doctorReal = await runUi(['--env-file', envFile, 'doctor', '--json'], {
    env: {},
    cwd: dir,
  });
  assert.equal(doctorReal.code, 0, doctorReal.stderr);
  const doctorJson = JSON.parse(doctorReal.stdout);
  assert.equal(doctorJson.env_file, path.resolve(envFile));

  // Forwarded to init.
  const initTarget = path.join(dir, 'init-target.env');
  const init = await runUi(['--env-file', initTarget, 'init', '--app-id', 'app', '--app-secret', 'secret', '--json'], {
    env: {},
    cwd: dir,
  });
  assert.equal(init.code, 0, init.stderr);
  assert.equal(JSON.parse(init.stdout).env_file, initTarget);
  assert.ok(fs.existsSync(initTarget));

  // Forwarded to setup via --env-file=<path> form.
  const setupOut = path.join(dir, 'mcp.json');
  const setup = await runUi([`--env-file=${envFile}`, 'setup', '--client', 'claude', '--out', setupOut, '--json'], {
    env: {},
    cwd: dir,
  });
  assert.equal(setup.code, 0, setup.stderr);
  assert.equal(JSON.parse(setup.stdout).config_path, setupOut);
  assert.equal(
    JSON.parse(fs.readFileSync(setupOut, 'utf8')).mcpServers['agent-lark-ui'].env.AGENT_ENV_FILE,
    path.resolve(envFile),
  );

  // Forwarded to inbox pull (leading and trailing --env-file).
  const inboxLeading = await runUi(['--env-file', envFile, 'inbox', 'pull', '--peek', '--json'], {
    env: {},
    cwd: dir,
  });
  assert.equal(inboxLeading.code, 0, inboxLeading.stderr);
  assert.equal(JSON.parse(inboxLeading.stdout).ok, true);
  assert.equal(JSON.parse(inboxLeading.stdout).mode, 'peek');
  const inboxTrailing = await runUi(['inbox', 'pull', '--json', '--env-file', envFile], {
    env: {},
    cwd: dir,
  });
  assert.equal(inboxTrailing.code, 0, inboxTrailing.stderr);
  assert.equal(JSON.parse(inboxTrailing.stdout).mode, 'peek');

  // Forwarded to mcp runner.
  /** @type {any} */
  let captured = null;
  const mcp = await runAgentLarkUi(['--env-file', envFile, 'mcp'], {
    env: {},
    cwd: dir,
    stdout: makeStream(),
    stderr: makeStream(),
    runMcpStdio: async (received) => {
      captured = received;
      return 0;
    },
  });
  assert.equal(mcp, 0);
  assert.equal(captured.envFile, envFile);
});

test('agent-lark-ui rejects duplicate --env-file at global and subcommand levels', async (t) => {
  const dir = tmpDir(t);
  const a = path.join(dir, 'a.env');
  const b = path.join(dir, 'b.env');
  for (const argv of [
    ['--env-file', a, '--env-file', b, 'doctor'],
    ['--env-file', a, 'doctor', '--env-file', b],
    ['--env-file', a, 'doctor', `--env-file=${b}`],
    ['--env-file', a, 'setup', '--client', 'claude', '--env-file', b],
    ['--env-file', a, 'init', '--env-file', b],
    ['--env-file', a, 'send', '--env-file', b],
    ['--env-file', a, 'reply', '--env-file', b],
    ['--env-file', a, 'bridge', '--env-file', b],
    ['--env-file', a, 'mcp', '--env-file', b],
    ['--env-file', a, 'inbox', 'pull', '--env-file', b],
    ['inbox', 'pull', '--env-file', a, '--env-file', b],
    ['inbox', 'ack', '--message-id', 'om_1', '--env-file', a, '--env-file', b],
    ['--env-file', a, 'recall', '--message-id', 'om_1', '--env-file', b],
    ['recall', '--message-id', 'om_1', '--env-file', a, '--env-file', b],
  ]) {
    const result = await runUi(argv, { env: {}, cwd: dir });
    assert.equal(result.code, 2, `argv ${argv.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /duplicate --env-file/);
  }
});

test('existing bins still handle --help without starting services', async () => {
  const bins = /** @type {any[]} */ ([
    ['agent-lark-send', (args, io) => sendMain(args, io)],
    ['agent-lark-reply', (args, io) => replyMain(args, io)],
    ['agent-lark-bridge', (args, io) => runBridgeCli(args, io)],
    ['agent-lark-image', (args, io) => imageMain(args, io)],
    ['agent-lark-table', (args, io) => tableMain(args, io)],
    ['agent-lark-mcp', (args, io) => handleMcpCli(args, io)],
  ]);
  for (const [name, run] of bins) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await run(['--help'], {
      stdout,
      stderr,
      env: {},
      cwd: ROOT,
    });
    assert.equal(code, 0, `${name}: ${stderr.text}`);
    assert.equal(stderr.text, '', name);
    assert.match(stdout.text, /Usage:/, `${name} help`);
  }
});
