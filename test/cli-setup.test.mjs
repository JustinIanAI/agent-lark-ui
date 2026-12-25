import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runSetup } from '../src/cli-setup.mjs';

// Keep parallel timing-sensitive existing suites ahead of this file's CPU work.
try {
  os.setPriority(0, 19);
} catch {
  // Best-effort on platforms without process priority support.
}

function tmpDir(t, prefix = 'agent-lark-cli-setup-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, name, contents, mode) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf8');
  if (mode !== undefined) fs.chmodSync(file, mode);
  return file;
}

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

function makePkgRoot(dir, { skill = false } = {}) {
  const pkgRoot = path.join(dir, 'pkg');
  fs.mkdirSync(path.join(pkgRoot, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgRoot, 'package.json'),
    JSON.stringify({ name: 'agent-lark-ui', version: '1.0.0' }),
    'utf8',
  );
  if (skill) {
    const skillDir = path.join(pkgRoot, 'skills', 'agent-lark-ui');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# skill sentinel bytes\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'references', 'b-schema.json'), '{"name":"b"}\n', 'utf8');
    fs.writeFileSync(path.join(skillDir, 'references', 'a-schema.json'), '{"name":"a"}\n', 'utf8');
  }
  return pkgRoot;
}

async function runSetupJson(argv, io) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runSetup(argv, { ...io, stdout, stderr });
  let json = null;
  if (stdout.text.trim() !== '') json = JSON.parse(stdout.text);
  return { code, stdout: stdout.text, stderr: stderr.text, json };
}

function canonicalBlock(command, envFile) {
  return [
    '[mcp_servers.agent-lark-ui]',
    `command = ${JSON.stringify(command)}`,
    'args = []',
    `env = { AGENT_ENV_FILE = ${JSON.stringify(envFile)} }`,
  ].join('\n');
}

function defaultCommand(pkgRoot) {
  return path.resolve(pkgRoot, 'bin', 'agent-lark-mcp.js'.replace('.js', '.mjs'));
}

function setupIo(dir, pkgRoot, extra = {}) {
  return {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    ...extra,
  };
}

// ── S1-T7: codex TOML setup ────────────────────────────────────────────────

test('setup codex creates canonical TOML block from CODEX_HOME, 0600, idempotent second run', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const codexHome = path.join(dir, 'codex-home');
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const target = path.join(codexHome, 'config.toml');
  const io = setupIo(dir, pkgRoot, { env: { CODEX_HOME: codexHome } });

  const first = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--json'], io);
  assert.equal(first.code, 0);
  assert.equal(first.stderr, '');
  assert.deepEqual(first.json, {
    ok: true,
    client: 'codex',
    status: 'configured',
    dry_run: false,
    config_path: target,
    config_changed: true,
    backup_path: null,
    skill_path: null,
    skill_files: [],
    mcp_command: command,
  });
  const expected = `${canonicalBlock(command, envFile)}\n`;
  assert.equal(fs.readFileSync(target, 'utf8'), expected);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);

  const before = fs.statSync(target);
  const second = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--json'], io);
  assert.equal(second.code, 0);
  assert.equal(second.json.status, 'already_configured');
  assert.equal(second.json.config_changed, false);
  assert.equal(second.json.backup_path, null);
  assert.equal(fs.readFileSync(target, 'utf8'), expected);
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
});

test('setup codex preserves unrelated tables/comments and appends canonical block with blank separator', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const target = writeFile(
    dir,
    'codex/config.toml',
    '# top comment\nmodel = "x"\n\n[profiles.default]\napproval = "never" # inline\n',
    0o640,
  );
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const original = fs.readFileSync(target, 'utf8');
  const first = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(first.code, 0);
  assert.equal(first.json.status, 'configured');
  // Existing content byte-preserved, existing mode preserved (never widened).
  const content = fs.readFileSync(target, 'utf8');
  assert.ok(content.startsWith(original));
  assert.equal(content, `${original}\n${canonicalBlock(command, envFile)}\n`);
  assert.equal(fs.statSync(target).mode & 0o777, 0o640);
  // Backup created with original bytes.
  assert.equal(first.json.backup_path, `${target}.bak`);
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);
  assert.equal(fs.statSync(`${target}.bak`).mode & 0o777, 0o640);

  const second = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(second.code, 0);
  assert.equal(second.json.status, 'already_configured');
  assert.equal(fs.readFileSync(target, 'utf8'), content);
});

test('setup codex differing canonical block conflicts without --force and --force replaces only the block', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const sibling = '[mcp_servers.other]\ncommand = "other"\nargs = []\n';
  const oldBlock = canonicalBlock('/old/mcp.mjs', '/old/env');
  const original = `# header\n${oldBlock}\n\n${sibling}`;
  const target = writeFile(dir, 'config.toml', original, 0o600);
  const before = fs.statSync(target);
  const io = setupIo(dir, pkgRoot);

  const conflict = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
  assert.equal(conflict.code, 1);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.code, 'MCP_SERVER_EXISTS');
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
  assert.ok(!fs.existsSync(`${target}.bak`));

  const forced = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--force', '--json'],
    io,
  );
  assert.equal(forced.code, 0);
  assert.equal(forced.json.status, 'configured');
  assert.equal(forced.json.config_changed, true);
  assert.equal(forced.json.backup_path, `${target}.bak`);
  const newContent = fs.readFileSync(target, 'utf8');
  assert.ok(newContent.startsWith('# header\n'));
  assert.ok(newContent.includes(canonicalBlock(command, envFile)));
  assert.ok(!newContent.includes('/old/mcp.mjs'));
  assert.ok(newContent.includes(sibling));
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);

  // Second --force is idempotent and does not rewrite the backup.
  const again = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--force', '--json'],
    io,
  );
  assert.equal(again.code, 0);
  assert.equal(again.json.status, 'already_configured');
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);
});

test('setup codex canonical block comparison tolerates trailing whitespace', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const block = canonicalBlock(command, envFile);
  const target = writeFile(dir, 'config.toml', `${block.replace(/\n/g, '  \n')}\n\n`);
  const original = fs.readFileSync(target, 'utf8');
  const result = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(result.code, 0);
  assert.equal(result.json.status, 'already_configured');
  assert.equal(fs.readFileSync(target, 'utf8'), original);
});

test('setup codex preserves sibling server declarations byte-for-byte', async (t) => {
  const fixtures = [
    '[mcp_servers.other]\ncommand = "other"\nargs = ["x"]\n',
    '[mcp_servers."other"]\ncommand = "other"\n',
    "[[mcp_servers.other]]\ncommand = 'other'\n",
    'mcp_servers.other.command = "other"\nmcp_servers.other.args = []\n',
    '[ mcp_servers . \'other\' ]\ncommand = "other"\n',
    '[mcp_servers.other]\nvalue = """\n[mcp_servers.agent-lark-ui]\n"""\n',
    '# [mcp_servers.agent-lark-ui]\n# mcp_servers = {}\n[profiles.x]\na = 1\n',
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const dir = tmpDir(t, `agent-lark-cli-setup-sib${index}-`);
    const pkgRoot = makePkgRoot(dir);
    const envFile = path.join(dir, 'lark.env');
    const command = defaultCommand(pkgRoot);
    const target = writeFile(dir, 'config.toml', fixture);
    const io = setupIo(dir, pkgRoot);

    const dry = await runSetupJson(
      ['--client', 'codex', '--env-file', envFile, '--out', target, '--dry-run', '--json'],
      io,
    );
    assert.equal(dry.code, 0, `fixture ${index} dry-run`);
    assert.equal(dry.json.status, 'dry_run');
    assert.equal(dry.json.config_changed, true);
    assert.equal(fs.readFileSync(target, 'utf8'), fixture);

    const first = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
    assert.equal(first.code, 0, `fixture ${index} first`);
    assert.equal(first.json.status, 'configured');
    const content = fs.readFileSync(target, 'utf8');
    const prefix = fixture.endsWith('\n') ? fixture : `${fixture}\n`;
    assert.equal(content, `${prefix}\n${canonicalBlock(command, envFile)}\n`);
    assert.ok(content.startsWith(fixture));

    const second = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
    assert.equal(second.code, 0);
    assert.equal(second.json.status, 'already_configured');
  }
});

test('setup codex fails closed on non-canonical container/target declarations even with --force', async (t) => {
  const fixtures = [
    '[mcp_servers."agent-lark-ui"]\ncommand = "x"\n',
    "[ mcp_servers . 'agent-lark-ui' ]\ncommand = 'x'\n",
    '[[mcp_servers.agent-lark-ui]]\ncommand = "x"\n',
    'mcp_servers.agent-lark-ui = { command = "x" }\n',
    'mcp_servers.agent-lark-ui.command = "x"\n',
    'mcp_servers . "agent-lark-ui" . env = { AGENT_ENV_FILE = "x" }\n',
    '[mcp_servers]\nagent-lark-ui = { command = "x" }\n',
    '[mcp_servers]\n',
    'mcp_servers = { other = { command = "x" } }\n',
    'mcp_servers = {}\n',
    '[[mcp_servers]]\n',
    '[mcp_servers.agent-lark-ui.env]\nAGENT_ENV_FILE = "x"\n',
    'mcp_servers."agent-lark-ui" = {}\n',
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const dir = tmpDir(t, `agent-lark-cli-setup-noncanon${index}-`);
    const pkgRoot = makePkgRoot(dir);
    const envFile = path.join(dir, 'lark.env');
    const target = writeFile(dir, 'config.toml', fixture);
    const before = fs.statSync(target);
    const io = setupIo(dir, pkgRoot);
    for (const extra of [[], ['--force'], ['--dry-run', '--force']]) {
      const result = await runSetupJson(
        ['--client', 'codex', '--env-file', envFile, '--out', target, '--json', ...extra],
        io,
      );
      assert.equal(result.code, 1, `fixture ${index} args ${extra.join(' ')}`);
      assert.equal(result.json.code, 'MCP_SERVER_EXISTS');
      assert.equal(fs.readFileSync(target, 'utf8'), fixture);
      assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
      assert.ok(!fs.existsSync(`${target}.bak`));
    }
  }
});

test('setup codex rejects malformed TOML header/key syntax with INVALID_CLIENT_CONFIG', async (t) => {
  const fixtures = [
    '[mcp_servers.agent-lark-ui\ncommand = "x"\n',
    '[mcp_servers..agent-lark-ui]\ncommand = "x"\n',
    '[mcp_servers."agent-lark-ui]\ncommand = "x"\n',
    '[mcp_servers.agent-lark-ui] trailing\ncommand = "x"\n',
    'mcp_servers."agent-lark-ui = "x"\n',
    'mcp_servers.agent-lark-ui. = "x"\n',
    '= "x"\n',
    '[mcp_servers.agent-lark-ui]]\ncommand = "x"\n',
    '[profiles.x]\nkey without equals\n',
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const dir = tmpDir(t, `agent-lark-cli-setup-bad${index}-`);
    const pkgRoot = makePkgRoot(dir);
    const envFile = path.join(dir, 'lark.env');
    const target = writeFile(dir, 'config.toml', fixture);
    const io = setupIo(dir, pkgRoot);
    for (const extra of [[], ['--force'], ['--dry-run']]) {
      const result = await runSetupJson(
        ['--client', 'codex', '--env-file', envFile, '--out', target, '--json', ...extra],
        io,
      );
      assert.equal(result.code, 1, `fixture ${index}`);
      assert.equal(result.json.code, 'INVALID_CLIENT_CONFIG');
      assert.equal(fs.readFileSync(target, 'utf8'), fixture);
      assert.ok(!fs.existsSync(`${target}.bak`));
    }
  }
});

test('setup codex dry-run previews snippet without creating dirs/files; --force previews replacement', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const codexHome = path.join(dir, 'missing-codex-home');
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const target = path.join(codexHome, 'config.toml');
  const io = setupIo(dir, pkgRoot, { env: { CODEX_HOME: codexHome } });

  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runSetup(['--client', 'codex', '--env-file', envFile, '--dry-run'], { ...io, stdout, stderr });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.ok(stdout.text.includes(target));
  assert.ok(stdout.text.includes('[mcp_servers.agent-lark-ui]'));
  assert.ok(stdout.text.includes('dry_run'));
  assert.ok(!fs.existsSync(codexHome));

  const jsonDry = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--dry-run', '--json'], io);
  assert.equal(jsonDry.code, 0);
  assert.equal(jsonDry.json.status, 'dry_run');
  assert.equal(jsonDry.json.dry_run, true);
  assert.equal(jsonDry.json.config_changed, true);
  assert.equal(jsonDry.json.config_path, target);
  assert.equal(jsonDry.json.mcp_command, command);
  assert.ok(!fs.existsSync(codexHome));

  // Force preview on existing canonical conflict.
  const oldBlock = canonicalBlock('/old/mcp.mjs', '/old/env');
  const existing = writeFile(dir, 'existing.toml', `${oldBlock}\n`, 0o600);
  const forcedDry = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', existing, '--dry-run', '--force', '--json'],
    io,
  );
  assert.equal(forcedDry.code, 0);
  assert.equal(forcedDry.json.status, 'dry_run');
  assert.equal(forcedDry.json.config_changed, true);
  assert.equal(forcedDry.json.backup_path, `${existing}.bak`);
  assert.equal(fs.readFileSync(existing, 'utf8'), `${oldBlock}\n`);
  assert.ok(!fs.existsSync(`${existing}.bak`));
});

test('setup codex dry-run on conflict exits 1 with zero writes', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const oldBlock = canonicalBlock('/old/mcp.mjs', '/old/env');
  const existing = writeFile(dir, 'config.toml', `${oldBlock}\n`);
  const result = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', existing, '--dry-run', '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(result.code, 1);
  assert.equal(result.json.code, 'MCP_SERVER_EXISTS');
  assert.equal(fs.readFileSync(existing, 'utf8'), `${oldBlock}\n`);
  assert.ok(!fs.existsSync(`${existing}.bak`));
});

// ── S1-T7: claude / cursor JSON setup ──────────────────────────────────────

test('setup claude creates .mcp.json in cwd with 0600, prints claude mcp add reference, idempotent', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const target = path.join(dir, '.mcp.json');
  const io = setupIo(dir, pkgRoot);

  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runSetup(['--client', 'claude', '--env-file', envFile], { ...io, stdout, stderr });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.ok(stdout.text.includes('configured'));
  assert.ok(stdout.text.includes(target));
  assert.ok(
    stdout.text.includes(`claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=${envFile} -- ${command}`),
  );
  const expectedObj = {
    mcpServers: {
      'agent-lark-ui': {
        command,
        args: [],
        env: { AGENT_ENV_FILE: envFile },
      },
    },
  };
  const expectedText = `${JSON.stringify(expectedObj, null, 2)}\n`;
  assert.equal(fs.readFileSync(target, 'utf8'), expectedText);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);

  const second = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--json'], io);
  assert.equal(second.code, 0);
  assert.equal(second.json.status, 'already_configured');
  assert.equal(second.json.config_changed, false);
  assert.equal(second.json.config_path, target);
  assert.equal(fs.readFileSync(target, 'utf8'), expectedText);
});

test('setup cursor writes ~/.cursor/mcp.json and --out overrides target', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const home = path.join(dir, 'home');
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const target = path.join(home, '.cursor', 'mcp.json');
  const first = await runSetupJson(
    ['--client', 'cursor', '--env-file', envFile, '--json'],
    setupIo(dir, pkgRoot, { env: { HOME: home } }),
  );
  assert.equal(first.code, 0);
  assert.equal(first.json.config_path, target);
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.deepEqual(parsed.mcpServers['agent-lark-ui'], {
    command,
    args: [],
    env: { AGENT_ENV_FILE: envFile },
  });

  const outTarget = path.join(dir, 'custom', 'cursor-mcp.json');
  const overridden = await runSetupJson(
    ['--client', 'cursor', '--env-file', envFile, '--out', 'custom/cursor-mcp.json', '--json'],
    setupIo(dir, pkgRoot, { env: { HOME: home } }),
  );
  assert.equal(overridden.code, 0);
  assert.equal(overridden.json.config_path, outTarget);
  assert.ok(fs.existsSync(outTarget));
});

test('setup claude merges into existing JSON preserving keys/servers and mode, backs up once', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const originalObj = {
    theme: 'dark',
    nested: { keep: [1, 2, 3] },
    mcpServers: {
      other: { command: 'other-bin', args: ['--x'] },
      'agent-lark-ui': { command: '/old', args: [], env: { AGENT_ENV_FILE: '/old.env' } },
    },
  };
  const original = `${JSON.stringify(originalObj, null, 2)}\n`;
  const target = writeFile(dir, '.mcp.json', original, 0o640);
  const io = setupIo(dir, pkgRoot);

  const conflict = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--json'], io);
  assert.equal(conflict.code, 1);
  assert.equal(conflict.json.code, 'MCP_SERVER_EXISTS');
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.ok(!fs.existsSync(`${target}.bak`));

  const forced = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--force', '--json'], io);
  assert.equal(forced.code, 0);
  assert.equal(forced.json.status, 'configured');
  assert.equal(forced.json.backup_path, `${target}.bak`);
  const merged = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.deepEqual(merged.theme, 'dark');
  assert.deepEqual(merged.nested, { keep: [1, 2, 3] });
  assert.deepEqual(merged.mcpServers.other, { command: 'other-bin', args: ['--x'] });
  assert.deepEqual(merged.mcpServers['agent-lark-ui'], {
    command,
    args: [],
    env: { AGENT_ENV_FILE: envFile },
  });
  assert.equal(fs.statSync(target).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);
  assert.equal(fs.statSync(`${target}.bak`).mode & 0o777, 0o640);

  const before = fs.statSync(target);
  const second = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--force', '--json'], io);
  assert.equal(second.code, 0);
  assert.equal(second.json.status, 'already_configured');
  assert.equal(second.json.backup_path, null);
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);
});

test('setup claude adds missing mcpServers key while preserving other top-level keys', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const original = '{"theme":"light","other":{"a":1}}\n';
  const target = writeFile(dir, '.mcp.json', original);
  const result = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--json'], setupIo(dir, pkgRoot));
  assert.equal(result.code, 0);
  const merged = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(merged.theme, 'light');
  assert.deepEqual(merged.other, { a: 1 });
  assert.ok(merged.mcpServers['agent-lark-ui']);
  assert.equal(fs.readFileSync(`${target}.bak`, 'utf8'), original);
});

test('setup claude rejects invalid existing JSON/non-object/non-object mcpServers with zero writes', async (t) => {
  const fixtures = [
    'not json at all',
    '[]',
    '"a string"',
    'null',
    '{"mcpServers": []}',
    '{"mcpServers": null}',
    '{"mcpServers": "x"}',
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const dir = tmpDir(t, `agent-lark-cli-setup-badjson${index}-`);
    const pkgRoot = makePkgRoot(dir);
    const envFile = path.join(dir, 'lark.env');
    const target = writeFile(dir, '.mcp.json', fixture, 0o640);
    const io = setupIo(dir, pkgRoot);
    for (const extra of [[], ['--force'], ['--dry-run'], ['--dry-run', '--force']]) {
      const result = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--json', ...extra], io);
      assert.equal(result.code, 1, `fixture ${index} ${extra.join(' ')}`);
      assert.equal(result.json.code, 'INVALID_CLIENT_CONFIG');
      assert.equal(fs.readFileSync(target, 'utf8'), fixture);
      assert.equal(fs.statSync(target).mode & 0o777, 0o640);
      assert.ok(!fs.existsSync(`${target}.bak`));
    }
  }
});

test('setup claude dry-run previews planned merge without writes and fails on conflict', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const original = '{"theme":"dark"}\n';
  const target = writeFile(dir, '.mcp.json', original);
  const io = setupIo(dir, pkgRoot);
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runSetup(['--client', 'claude', '--env-file', envFile, '--dry-run'], { ...io, stdout, stderr });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.ok(stdout.text.includes(target));
  assert.ok(stdout.text.includes('agent-lark-ui'));
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.ok(!fs.existsSync(`${target}.bak`));

  const jsonDry = await runSetupJson(['--client', 'claude', '--env-file', envFile, '--dry-run', '--json'], io);
  assert.equal(jsonDry.code, 0);
  assert.equal(jsonDry.json.status, 'dry_run');
  assert.equal(jsonDry.json.dry_run, true);
  assert.equal(jsonDry.json.config_changed, true);
  assert.equal(fs.readFileSync(target, 'utf8'), original);

  const conflictTarget = writeFile(
    dir,
    'conflict/.mcp.json',
    '{"mcpServers":{"agent-lark-ui":{"command":"/old","args":[],"env":{"AGENT_ENV_FILE":"/x"}}}}\n',
  );
  const conflictDry = await runSetupJson(
    ['--client', 'claude', '--env-file', envFile, '--out', conflictTarget, '--dry-run', '--json'],
    io,
  );
  assert.equal(conflictDry.code, 1);
  assert.equal(conflictDry.json.code, 'MCP_SERVER_EXISTS');
  assert.ok(!fs.existsSync(`${conflictTarget}.bak`));
});

// ── S1-T7: env-file path precedence and usage errors ───────────────────────

test('setup env path precedence: --env-file > AGENT_ENV_FILE > FEISHU_ENV_FILE > existing resolver > MISSING_ENV_FILE', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const command = defaultCommand(pkgRoot);
  const flagPath = path.join(dir, 'flag.env');
  const agentPath = path.join(dir, 'agent.env');
  const feishuPath = path.join(dir, 'feishu.env');
  const cwdDir = path.join(dir, 'proj');
  const cwdEnv = writeFile(cwdDir, '.env', 'SENTINEL_CONTENT=do-not-read-this\n');
  const targetFor = (name) => path.join(dir, `${name}.mcp.json`);

  // 1. flag wins over env vars (relative resolved against cwd).
  const p1 = await runSetupJson(
    ['--client', 'claude', '--env-file', 'rel-flag.env', '--out', targetFor('p1'), '--json'],
    setupIo(dir, pkgRoot, {
      env: { AGENT_ENV_FILE: agentPath, FEISHU_ENV_FILE: feishuPath },
    }),
  );
  assert.equal(p1.code, 0);
  assert.equal(
    JSON.parse(fs.readFileSync(targetFor('p1'), 'utf8')).mcpServers['agent-lark-ui'].env.AGENT_ENV_FILE,
    path.resolve(dir, 'rel-flag.env'),
  );

  // 2. AGENT_ENV_FILE wins over FEISHU_ENV_FILE.
  const p2 = await runSetupJson(
    ['--client', 'claude', '--out', targetFor('p2'), '--json'],
    setupIo(dir, pkgRoot, {
      env: { AGENT_ENV_FILE: 'rel-agent.env', FEISHU_ENV_FILE: feishuPath },
    }),
  );
  assert.equal(p2.code, 0);
  assert.equal(
    JSON.parse(fs.readFileSync(targetFor('p2'), 'utf8')).mcpServers['agent-lark-ui'].env.AGENT_ENV_FILE,
    path.resolve(dir, 'rel-agent.env'),
  );

  // 3. FEISHU_ENV_FILE used when AGENT_ENV_FILE empty/whitespace.
  const p3 = await runSetupJson(
    ['--client', 'claude', '--out', targetFor('p3'), '--json'],
    setupIo(dir, pkgRoot, {
      env: { AGENT_ENV_FILE: '   ', FEISHU_ENV_FILE: feishuPath },
    }),
  );
  assert.equal(p3.code, 0);
  assert.equal(
    JSON.parse(fs.readFileSync(targetFor('p3'), 'utf8')).mcpServers['agent-lark-ui'].env.AGENT_ENV_FILE,
    path.resolve(feishuPath),
  );

  // 4. Unified resolver finds existing <cwd>/.env.
  const p4 = await runSetupJson(
    ['--client', 'claude', '--out', targetFor('p4'), '--json'],
    setupIo(cwdDir, pkgRoot, { env: {} }),
  );
  assert.equal(p4.code, 0);
  assert.equal(
    JSON.parse(fs.readFileSync(targetFor('p4'), 'utf8')).mcpServers['agent-lark-ui'].env.AGENT_ENV_FILE,
    path.resolve(cwdEnv),
  );
  for (const name of ['p1', 'p2', 'p3', 'p4']) {
    const text = fs.readFileSync(targetFor(name), 'utf8');
    assert.ok(!text.includes('SENTINEL_CONTENT'));
    assert.ok(!text.includes('do-not-read-this'));
  }

  // 5. Nothing found → exit 2 MISSING_ENV_FILE, zero writes/dirs.
  const emptyCwd = path.join(dir, 'no-env-project');
  const missing = await runSetupJson(
    ['--client', 'claude', '--json'],
    setupIo(emptyCwd, pkgRoot, {
      env: { AGENT_ENV_FILE: '', FEISHU_ENV_FILE: '  ' },
    }),
  );
  assert.equal(missing.code, 2);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.code, 'MISSING_ENV_FILE');
  assert.ok(!fs.existsSync(path.join(emptyCwd, '.mcp.json')));
  assert.ok(!fs.existsSync(emptyCwd));

  // Human mode MISSING_ENV_FILE diagnostic.
  const hOut = makeStream();
  const hErr = makeStream();
  const humanMissing = await runSetup(['--client', 'claude'], {
    ...setupIo(emptyCwd, pkgRoot, { env: {} }),
    stdout: hOut,
    stderr: hErr,
  });
  assert.equal(humanMissing, 2);
  assert.equal(hOut.text, '');
  assert.match(hErr.text, /--env-file/);
  assert.match(hErr.text, /init/);
});

test('setup never writes env file secrets into client config or output', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const sentinel = 'setup-secret-sentinel-1f9e';
  const envFile = writeFile(
    dir,
    'lark.env',
    `LARK_APP_ID=app\nLARK_APP_SECRET=${sentinel}\nAGENT_WEBHOOK_URL=https://example.invalid/hook/${sentinel}\n`,
  );
  const { code, stdout, stderr, json } = await runSetupJson(
    ['--client', 'claude', '--env-file', envFile, '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(code, 0);
  const configText = fs.readFileSync(json.config_path, 'utf8');
  for (const text of [configText, stdout, stderr]) {
    assert.ok(!text.includes(sentinel));
  }
});

test('setup --command and --out overrides; usage errors and help', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const result = await runSetupJson(
    ['--client', 'claude', '--env-file', envFile, '--command', '/custom/node', '--out', 'nested/out.json', '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(result.code, 0);
  assert.equal(result.json.mcp_command, '/custom/node');
  assert.equal(result.json.config_path, path.join(dir, 'nested', 'out.json'));
  const content = JSON.parse(fs.readFileSync(result.json.config_path, 'utf8'));
  assert.equal(content.mcpServers['agent-lark-ui'].command, '/custom/node');

  for (const flag of ['--help', '-h']) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runSetup([flag], {
      ...setupIo(dir, pkgRoot),
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    assert.equal(stderr.text, '');
    assert.match(stdout.text, /agent-lark-ui setup/);
    for (const token of [
      '--client',
      'codex',
      'claude',
      'cursor',
      '--install-skill',
      '--dry-run',
      '--env-file',
      '--command',
      '--out',
      '--skill-dir',
      '--force',
      '--json',
    ]) {
      assert.ok(stdout.text.includes(token), `usage should mention ${token}`);
    }
  }

  for (const argv of [
    [],
    ['--client', 'vscode'],
    ['--client'],
    ['--bogus'],
    ['--client', 'claude', 'extra'],
    ['--client', 'claude', '--out', 'a', '--out', 'b'],
    ['--client', 'claude', '--env-file', 'a', '--env-file', 'b'],
    ['--client', 'codex', '--env-file', 'a.env', '--command', 'bad\ncmd'],
    ['--client', 'codex', '--env-file', 'a\nb.env'],
    ['--client', 'codex', '--env-file', 'ok.env', '--out', 'bad\u0001path'],
    ['--client', 'codex', '--env-file', 'ok.env', '--skill-dir', 'bad\npath'],
  ]) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runSetup(argv, {
      ...setupIo(dir, pkgRoot),
      stdout,
      stderr,
    });
    assert.equal(code, 2, `argv: ${argv.join(' ')}`);
    assert.equal(stdout.text, '');
    assert.ok(stderr.text.length > 0);
  }

  const jsonUsage = await runSetupJson(['--client', 'vscode', '--json'], setupIo(dir, pkgRoot));
  assert.equal(jsonUsage.code, 2);
  assert.equal(jsonUsage.json.code, 'USAGE_ERROR');
  assert.ok(!fs.existsSync(path.join(dir, '.mcp.json')));
});

// ── S1-T7: --install-skill ─────────────────────────────────────────────────

test('setup --install-skill copies SKILL.md and sorted references/*.json to client default dir', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir, { skill: true });
  const envFile = path.join(dir, 'lark.env');
  const skillSource = path.join(pkgRoot, 'skills', 'agent-lark-ui');
  const expectedFiles = ['SKILL.md', 'references/a-schema.json', 'references/b-schema.json'];

  const targets = [
    {
      client: 'codex',
      env: { CODEX_HOME: path.join(dir, 'codex-home') },
      skillDir: path.join(dir, 'codex-home', 'skills', 'agent-lark-ui'),
    },
    {
      client: 'claude',
      env: { HOME: path.join(dir, 'home') },
      skillDir: path.join(dir, 'home', '.claude', 'skills', 'agent-lark-ui'),
    },
    {
      client: 'cursor',
      env: { HOME: path.join(dir, 'home') },
      skillDir: path.join(dir, 'home', '.cursor', 'skills', 'agent-lark-ui'),
    },
  ];
  for (const entry of targets) {
    const out = path.join(dir, `${entry.client}-mcp.json`);
    const result = await runSetupJson(
      ['--client', entry.client, '--env-file', envFile, '--out', out, '--install-skill', '--json'],
      setupIo(dir, pkgRoot, { env: entry.env }),
    );
    assert.equal(result.code, 0, `client ${entry.client}`);
    assert.equal(result.json.skill_path, entry.skillDir);
    assert.deepEqual(result.json.skill_files, expectedFiles);
    for (const rel of expectedFiles) {
      assert.deepEqual(fs.readFileSync(path.join(entry.skillDir, rel)), fs.readFileSync(path.join(skillSource, rel)));
    }
    assert.equal(fs.statSync(entry.skillDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(entry.skillDir, 'references')).mode & 0o777, 0o700);
  }
});

test('setup --install-skill --skill-dir overrides destination, preserves unrelated files, idempotent', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir, { skill: true });
  const envFile = path.join(dir, 'lark.env');
  const skillDest = path.join(dir, 'custom-skill-dest');
  fs.mkdirSync(skillDest, { recursive: true });
  fs.writeFileSync(path.join(skillDest, 'unrelated.txt'), 'keep me\n', 'utf8');
  const io = setupIo(dir, pkgRoot);

  const result = await runSetupJson(
    [
      '--client',
      'claude',
      '--env-file',
      envFile,
      '--out',
      path.join(dir, '.mcp.json'),
      '--install-skill',
      '--skill-dir',
      skillDest,
      '--json',
    ],
    io,
  );
  assert.equal(result.code, 0);
  assert.equal(result.json.skill_path, skillDest);
  assert.equal(fs.readFileSync(path.join(skillDest, 'unrelated.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.readFileSync(path.join(skillDest, 'SKILL.md'), 'utf8'), '# skill sentinel bytes\n');

  // Overwrite package-owned file changed at destination idempotently.
  fs.writeFileSync(path.join(skillDest, 'SKILL.md'), 'stale\n', 'utf8');
  const again = await runSetupJson(
    [
      '--client',
      'claude',
      '--env-file',
      envFile,
      '--out',
      path.join(dir, '.mcp.json'),
      '--install-skill',
      '--skill-dir',
      skillDest,
      '--json',
    ],
    io,
  );
  assert.equal(again.code, 0);
  assert.equal(again.json.status, 'already_configured');
  assert.equal(fs.readFileSync(path.join(skillDest, 'SKILL.md'), 'utf8'), '# skill sentinel bytes\n');
  assert.equal(fs.readFileSync(path.join(skillDest, 'unrelated.txt'), 'utf8'), 'keep me\n');
});

test('setup --install-skill --dry-run lists planned copies with zero writes/dirs', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir, { skill: true });
  const envFile = path.join(dir, 'lark.env');
  const skillDest = path.join(dir, 'dry-skill-dest');
  const out = path.join(dir, 'dry-mcp.json');
  const io = setupIo(dir, pkgRoot);

  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runSetup(
    [
      '--client',
      'claude',
      '--env-file',
      envFile,
      '--out',
      out,
      '--install-skill',
      '--skill-dir',
      skillDest,
      '--dry-run',
    ],
    { ...io, stdout, stderr },
  );
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.ok(stdout.text.includes('skills/agent-lark-ui/SKILL.md'));
  assert.ok(stdout.text.includes('skills/agent-lark-ui/references/a-schema.json'));
  assert.ok(stdout.text.includes(path.join(skillDest, 'SKILL.md')));
  assert.ok(!fs.existsSync(skillDest));
  assert.ok(!fs.existsSync(out));

  const jsonDry = await runSetupJson(
    [
      '--client',
      'claude',
      '--env-file',
      envFile,
      '--out',
      out,
      '--install-skill',
      '--skill-dir',
      skillDest,
      '--dry-run',
      '--json',
    ],
    io,
  );
  assert.equal(jsonDry.code, 0);
  assert.equal(jsonDry.json.dry_run, true);
  assert.equal(jsonDry.json.status, 'dry_run');
  assert.equal(jsonDry.json.skill_path, skillDest);
  assert.deepEqual(jsonDry.json.skill_files, ['SKILL.md', 'references/a-schema.json', 'references/b-schema.json']);
  assert.deepEqual(jsonDry.json.skill_copies, [
    {
      from: 'skills/agent-lark-ui/SKILL.md',
      to: path.join(skillDest, 'SKILL.md'),
    },
    {
      from: 'skills/agent-lark-ui/references/a-schema.json',
      to: path.join(skillDest, 'references', 'a-schema.json'),
    },
    {
      from: 'skills/agent-lark-ui/references/b-schema.json',
      to: path.join(skillDest, 'references', 'b-schema.json'),
    },
  ]);
  assert.ok(!fs.existsSync(skillDest));
  assert.ok(!fs.existsSync(out));
});

test('setup --install-skill fails closed on missing source or unexpected symlink with zero writes', async (t) => {
  // Missing skill source.
  const dir1 = tmpDir(t);
  const pkgMissing = makePkgRoot(dir1, { skill: false });
  const envFile1 = path.join(dir1, 'lark.env');
  const out1 = path.join(dir1, 'out.json');
  const dest1 = path.join(dir1, 'skill-dest');
  const missing = await runSetupJson(
    ['--client', 'claude', '--env-file', envFile1, '--out', out1, '--install-skill', '--skill-dir', dest1, '--json'],
    setupIo(dir1, pkgMissing),
  );
  assert.equal(missing.code, 1);
  assert.equal(missing.json.ok, false);
  assert.ok(!fs.existsSync(out1));
  assert.ok(!fs.existsSync(dest1));

  // Symlink escape in skill source references.
  const dir2 = tmpDir(t);
  const pkgSymlink = makePkgRoot(dir2, { skill: true });
  const outside = writeFile(dir2, 'outside-secret.json', '{"outside":true}\n');
  fs.symlinkSync(outside, path.join(pkgSymlink, 'skills', 'agent-lark-ui', 'references', 'evil.json'));
  const envFile2 = path.join(dir2, 'lark.env');
  const out2 = path.join(dir2, 'out.json');
  const dest2 = path.join(dir2, 'skill-dest');
  const symlinkResult = await runSetupJson(
    ['--client', 'claude', '--env-file', envFile2, '--out', out2, '--install-skill', '--skill-dir', dest2, '--json'],
    setupIo(dir2, pkgSymlink),
  );
  assert.equal(symlinkResult.code, 1);
  assert.equal(symlinkResult.json.ok, false);
  assert.ok(!fs.existsSync(out2));
  assert.ok(!fs.existsSync(dest2));
});

test('setup install-skill does not run when config step fails closed', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir, { skill: true });
  const envFile = path.join(dir, 'lark.env');
  const skillDest = path.join(dir, 'skill-dest');
  const conflictTarget = writeFile(
    dir,
    '.mcp.json',
    '{"mcpServers":{"agent-lark-ui":{"command":"/old","args":[],"env":{"AGENT_ENV_FILE":"/x"}}}}\n',
  );
  const before = fs.statSync(conflictTarget);
  const result = await runSetupJson(
    ['--client', 'claude', '--env-file', envFile, '--install-skill', '--skill-dir', skillDest, '--json'],
    setupIo(dir, pkgRoot),
  );
  assert.equal(result.code, 1);
  assert.equal(result.json.code, 'MCP_SERVER_EXISTS');
  assert.equal(fs.statSync(conflictTarget).mtimeMs, before.mtimeMs);
  assert.ok(!fs.existsSync(skillDest));
});

// ── Codex Round 1 P2-2: skill destination conflicts fail in plan phase ─────

test('P2-2: setup --dry-run and actual run fail closed for a regular-file --skill-dir with zero config writes', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir, { skill: true });
  const envFile = path.join(dir, 'lark.env');
  const skillFile = writeFile(dir, 'skill-file-target', 'not a directory\n');
  const out = path.join(dir, 'out-mcp.json');
  const io = setupIo(dir, pkgRoot);

  for (const extra of [['--dry-run'], []]) {
    const result = await runSetupJson(
      [
        '--client',
        'claude',
        '--env-file',
        envFile,
        '--out',
        out,
        '--install-skill',
        '--skill-dir',
        skillFile,
        '--json',
        ...extra,
      ],
      io,
    );
    assert.equal(result.code, 1, `args ${extra.join(' ')}`);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'IO_ERROR');
    assert.match(result.json.message, /not a directory/);
    assert.ok(!fs.existsSync(out));
    assert.ok(!fs.existsSync(`${out}.bak`));
    assert.equal(fs.readFileSync(skillFile, 'utf8'), 'not a directory\n');
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['pkg', 'skill-file-target']);
});

test('P2-2: setup --dry-run and actual run fail closed for a symlink --skill-dir with zero config or skill writes', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir, { skill: true });
  const envFile = path.join(dir, 'lark.env');
  const out = path.join(dir, 'out-mcp.json');
  const realDir = path.join(dir, 'real-skill-target');
  fs.mkdirSync(realDir);
  const skillLink = path.join(dir, 'skill-link-target');
  fs.symlinkSync(realDir, skillLink, 'dir');
  const io = setupIo(dir, pkgRoot);

  for (const extra of [['--dry-run'], []]) {
    const result = await runSetupJson(
      [
        '--client',
        'claude',
        '--env-file',
        envFile,
        '--out',
        out,
        '--install-skill',
        '--skill-dir',
        skillLink,
        '--json',
        ...extra,
      ],
      io,
    );
    assert.equal(result.code, 1, `args ${extra.join(' ')}`);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'IO_ERROR');
    assert.match(result.json.message, /not a directory/);
    assert.ok(!fs.existsSync(out));
    assert.ok(!fs.existsSync(`${out}.bak`));
    assert.deepEqual(fs.readdirSync(realDir), []);
  }
  assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['pkg', 'real-skill-target', 'skill-link-target']);
});

// ── Codex Round 1 P2-3: TOML value syntax completeness ─────────────────────

test('P2-3: codex TOML accepts escaped triple quotes, line continuations, multiline arrays and preserves siblings byte-for-byte', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const fixture = [
    '[mcp_servers.other]',
    'command = "other"',
    'args = [',
    '  "x",',
    '  "y",',
    ']',
    'escaped = """',
    'inside \\""" still string',
    '"""',
    'continued = """first line \\',
    'second line"""',
    "literal = '''single 'quoted' docs'''",
    'inline = { a = 1, b = [2, 3] }',
    '',
    '[profiles.x]',
    'title = """\\""" leading escaped triple"""',
    '',
  ].join('\n');
  const target = writeFile(dir, 'config.toml', fixture);
  const io = setupIo(dir, pkgRoot);

  const dry = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--dry-run', '--json'],
    io,
  );
  assert.equal(dry.code, 0, JSON.stringify(dry.json));
  assert.equal(dry.json.status, 'dry_run');
  assert.equal(dry.json.config_changed, true);
  assert.equal(fs.readFileSync(target, 'utf8'), fixture);

  const first = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
  assert.equal(first.code, 0, JSON.stringify(first.json));
  assert.equal(first.json.status, 'configured');
  const content = fs.readFileSync(target, 'utf8');
  assert.ok(content.startsWith(fixture));
  assert.equal(content.slice(fixture.length), `\n${canonicalBlock(command, envFile)}\n`);

  const second = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
  assert.equal(second.code, 0);
  assert.equal(second.json.status, 'already_configured');
});

test('P2-3: codex TOML rejects incomplete values and unterminated strings/arrays/tables with zero writes', async (t) => {
  const fixtures = [
    '[profiles.x]\nfoo =\n',
    '[profiles.x]\nfoo =   # comment\n',
    '[profiles.x]\nfoo = "unterminated\n',
    "[profiles.x]\nfoo = 'unterminated\n",
    "[profiles.x]\nfoo = '''unterminated\n",
    '[profiles.x]\nfoo = """unterminated\n',
    '[profiles.x]\nfoo = [1,\n',
    '[profiles.x]\nfoo = { a = 1\n',
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const dir = tmpDir(t, `agent-lark-cli-setup-badvalue${index}-`);
    const pkgRoot = makePkgRoot(dir);
    const envFile = path.join(dir, 'lark.env');
    const target = writeFile(dir, 'config.toml', fixture);
    const before = fs.statSync(target);
    const io = setupIo(dir, pkgRoot);
    for (const extra of [[], ['--force'], ['--dry-run'], ['--dry-run', '--force']]) {
      const result = await runSetupJson(
        ['--client', 'codex', '--env-file', envFile, '--out', target, '--json', ...extra],
        io,
      );
      assert.equal(result.code, 1, `fixture ${index} args ${extra.join(' ')}`);
      assert.equal(result.json.ok, false, `fixture ${index}`);
      assert.equal(result.json.code, 'INVALID_CLIENT_CONFIG', `fixture ${index}`);
      assert.equal(fs.readFileSync(target, 'utf8'), fixture, `fixture ${index}`);
      assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs, `fixture ${index}`);
      assert.ok(!fs.existsSync(`${target}.bak`), `fixture ${index}`);
    }
  }
});

test('P2-2: codex TOML rejects unmatched brackets, trailing tokens, and illegal scalar tokens with zero writes', async (t) => {
  const fixtures = [
    'foo = ]\n',
    'foo = }\n',
    'foo = [1}\n',
    'foo = { a = 1]\n',
    'foo = "x" garbage\n',
    'foo = 1abc\n',
    'foo = [1] garbage\n',
    'foo = { a = 1 } garbage\n',
    'foo = true extra\n',
    'foo = [[1]\n',
    'foo = { a = [1 } ]\n',
  ];
  for (const [index, fixture] of fixtures.entries()) {
    const dir = tmpDir(t, `agent-lark-cli-setup-r2badvalue${index}-`);
    const pkgRoot = makePkgRoot(dir);
    const envFile = path.join(dir, 'lark.env');
    const target = writeFile(dir, 'config.toml', fixture);
    const before = fs.statSync(target);
    const io = setupIo(dir, pkgRoot);
    for (const extra of [['--dry-run'], [], ['--dry-run', '--force'], ['--force']]) {
      const result = await runSetupJson(
        ['--client', 'codex', '--env-file', envFile, '--out', target, '--json', ...extra],
        io,
      );
      assert.equal(result.code, 1, `fixture ${index} args ${extra.join(' ')}`);
      assert.equal(result.json.ok, false, `fixture ${index}`);
      assert.equal(result.json.code, 'INVALID_CLIENT_CONFIG', `fixture ${index}`);
      assert.equal(fs.readFileSync(target, 'utf8'), fixture, `fixture ${index}`);
      assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs, `fixture ${index}`);
      assert.ok(!fs.existsSync(`${target}.bak`), `fixture ${index}`);
    }
  }
});

test('P2-2: codex TOML accepts valid scalar syntaxes and preserves sibling content byte-for-byte', async (t) => {
  const dir = tmpDir(t, 'agent-lark-cli-setup-r2scalars-');
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const command = defaultCommand(pkgRoot);
  const fixture = [
    '[profiles.x]',
    'bool_value = true',
    'int_value = 1_000',
    'hex_value = 0xFF',
    'oct_value = 0o755',
    'bin_value = 0b1010',
    'float_value = 1.5e3',
    'inf_value = +inf',
    'nan_value = -nan',
    'date_value = 1979-05-27',
    'datetime_value = 1979-05-27T07:32:00Z',
    'local_datetime = 1979-05-27 07:32:00',
    'time_value = 07:32:00.999999',
    'trailing_comment = "ok" # trailing comment',
    '',
  ].join('\n');
  const target = writeFile(dir, 'config.toml', fixture);
  const io = setupIo(dir, pkgRoot);

  const dry = await runSetupJson(
    ['--client', 'codex', '--env-file', envFile, '--out', target, '--dry-run', '--json'],
    io,
  );
  assert.equal(dry.code, 0, JSON.stringify(dry.json));
  assert.equal(fs.readFileSync(target, 'utf8'), fixture);

  const live = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
  assert.equal(live.code, 0, JSON.stringify(live.json));
  const content = fs.readFileSync(target, 'utf8');
  assert.ok(content.startsWith(fixture));
  assert.equal(content.slice(fixture.length), `\n${canonicalBlock(command, envFile)}\n`);
});

test('setup module source contains no child_process or process-spawning helpers', () => {
  const source = fs.readFileSync(new URL('../src/cli-setup.mjs', import.meta.url), 'utf8');
  assert.ok(!/child_process/.test(source));
  assert.ok(!/\bspawn(Sync)?\b/.test(source));
  assert.ok(!/\bexec(File|Sync)?\b/.test(source));
});

test('setup strips C1 control characters from IO_ERROR diagnostics via shared oneLine', async (t) => {
  const dir = tmpDir(t, 'agent-lark-cli-setup-c1-');
  const pkgRoot = makePkgRoot(dir);
  const envFile = path.join(dir, 'lark.env');
  const blocker = writeFile(dir, 'not-a-dir\u009b\u0085', 'file');
  const target = path.join(blocker, 'config.toml');
  const io = setupIo(dir, pkgRoot);

  const res = await runSetupJson(['--client', 'codex', '--env-file', envFile, '--out', target, '--json'], io);
  assert.equal(res.code, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.code, 'IO_ERROR');
  const prefix = `cannot write ${target}: `;
  assert.ok(res.json.message.startsWith(prefix), `unexpected message: ${res.json.message}`);
  const detail = res.json.message.slice(prefix.length);
  assert.ok(detail.includes('not-a-dir'), `expected blocker name in detail: ${detail}`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional assertion against C0/C1 control characters
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(detail), false);
});
