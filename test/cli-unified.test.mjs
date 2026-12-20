import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  readPackageVersion,
  isSoleVersionFlag,
  writeVersion,
} from '../src/cli-meta.mjs';
import { MCP_TOOLS } from '../src/mcp-server.mjs';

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

function runBin(name, args, { cwd = ROOT, input = '', timeout = 10_000 } = {}) {
  return spawnSync(process.execPath, [path.join(BIN_DIR, name), ...args], {
    cwd,
    encoding: 'utf8',
    env: {},
    input,
    timeout,
  });
}

test('readPackageVersion reads package.json version dynamically', (t) => {
  assert.equal(readPackageVersion(), PKG.version);
  assert.equal(readPackageVersion(), '0.9.1');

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
  writeVersion({ write: (chunk) => { out += chunk; } }, '1.2.3');
  assert.equal(out, '1.2.3\n');
});

test('every bin reports the dynamic package version for --version and -v', (t) => {
  const cwd = tmpDir(t);
  const before = snapshotDir(cwd);
  for (const name of [
    'agent-lark-send.mjs',
    'agent-lark-reply.mjs',
    'agent-lark-bridge.mjs',
    'agent-lark-image.mjs',
    'agent-lark-table.mjs',
    'agent-lark-mcp.mjs',
  ]) {
    for (const flag of ['--version', '-v']) {
      const result = runBin(name, [flag], { cwd });
      assert.equal(result.status, 0, `${name} ${flag}: ${result.stderr}`);
      assert.equal(result.stdout, `${PKG.version}\n`, `${name} ${flag}`);
      assert.equal(result.stderr, '', `${name} ${flag}`);
      assert.equal(result.signal, null, `${name} ${flag} timed out`);
    }
  }
  assert.deepEqual(snapshotDir(cwd), before);
});

test('agent-lark-mcp meta and help flags do not wait on stdin or run the server', () => {
  for (const flag of ['--version', '-v']) {
    const result = runBin('agent-lark-mcp.mjs', [flag], { input: '', timeout: 5_000 });
    assert.equal(result.status, 0, `${flag}: ${result.stderr}`);
    assert.equal(result.stdout, `${PKG.version}\n`);
    assert.equal(result.stderr, '');
  }

  for (const flag of ['--help', '-h']) {
    const result = runBin('agent-lark-mcp.mjs', [flag], { input: '', timeout: 5_000 });
    assert.equal(result.status, 0, `${flag}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Usage:/);
    for (const tool of MCP_TOOLS) {
      assert.ok(result.stdout.includes(tool.name), `missing tool ${tool.name}`);
    }
  }

  const bogus = runBin('agent-lark-mcp.mjs', ['--bogus'], { input: '', timeout: 5_000 });
  assert.equal(bogus.status, 2);
  assert.equal(bogus.signal, null, 'unknown flag must not hang on stdio');
  assert.notEqual(bogus.stderr.trim(), '');
});

test('agent-lark-mcp bin keeps the locked stdio literal and has no template knobs', () => {
  const source = fs.readFileSync(path.join(BIN_DIR, 'agent-lark-mcp.mjs'), 'utf8');
  assert.match(source, /process\.exitCode = await runMcpStdio\(\);/);
  assert.equal(source.includes('templateFile'), false);
  assert.equal(source.includes('templatesDir'), false);
});

test('mixed version flag with other arguments is a usage error', () => {
  for (const name of [
    'agent-lark-send.mjs',
    'agent-lark-reply.mjs',
    'agent-lark-table.mjs',
    'agent-lark-image.mjs',
    'agent-lark-mcp.mjs',
  ]) {
    const result = runBin(name, ['--version', '--help'], { input: '', timeout: 5_000 });
    assert.equal(result.status, 2, `${name}: ${result.stderr}`);
    assert.equal(result.signal, null, `${name} timed out`);
    assert.notEqual(result.stderr.trim(), '');
  }
});
