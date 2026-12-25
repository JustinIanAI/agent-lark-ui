import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  TomlScanError,
  isValidTomlScalar,
  parseKeyPath,
  parseTomlAssignment,
  parseTomlHeader,
  parseTomlValueAt,
  scanToml,
} from '../src/internal/toml.mjs';

test('internal/toml: zero internal src/ imports', () => {
  const source = fs.readFileSync(new URL('../src/internal/toml.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s+/m.test(source), false, 'src/internal/toml.mjs must have zero imports');
});

test('internal/toml: parseKeyPath supports bare, quoted, literal, and dotted keys', () => {
  assert.deepEqual(parseKeyPath('mcp_servers.agent-lark-ui', 0).path, ['mcp_servers', 'agent-lark-ui']);
  assert.deepEqual(parseKeyPath('"mcp_servers"."agent-lark-ui"', 0).path, ['mcp_servers', 'agent-lark-ui']);
  assert.deepEqual(parseKeyPath("'a.b'.c", 0).path, ['a.b', 'c']);
  assert.equal(parseKeyPath('"unterminated', 0).error, true);
});

test('internal/toml: parseTomlHeader and parseTomlAssignment validate syntax', () => {
  assert.deepEqual(parseTomlHeader('[mcp_servers.agent-lark-ui] # comment').path, ['mcp_servers', 'agent-lark-ui']);
  assert.deepEqual(parseTomlHeader('[[items]]').path, ['items']);
  assert.equal(parseTomlHeader('[broken').error, true);
  assert.equal(parseTomlHeader('[ok] trailing').error, true);

  const assign = parseTomlAssignment('command = "/usr/bin/node"');
  assert.deepEqual(assign.path, ['command']);
  assert.equal(assign.valueOffset, 9);
  assert.equal(parseTomlAssignment('missing_equals').error, true);
});

test('internal/toml: scalar and value syntax validation handles strings, arrays, inline tables, multiline', () => {
  assert.equal(isValidTomlScalar('true'), true);
  assert.equal(isValidTomlScalar('42_000'), true);
  assert.equal(isValidTomlScalar('0xdead_beef'), true);
  assert.equal(isValidTomlScalar('3.14e-2'), true);
  assert.equal(isValidTomlScalar('2026-12-24T10:20:30Z'), true);
  assert.equal(isValidTomlScalar('not_a_scalar'), false);

  const multiline = 'a = """\nhello\nworld\n"""\n';
  assert.ok(parseTomlValueAt(multiline, 3) > 10);

  const arrayAndInline = 'v = [\n  { k = "x", n = 1 },\n  \'lit\',\n]\n';
  assert.ok(parseTomlValueAt(arrayAndInline, 3) > 10);

  assert.throws(() => parseTomlValueAt('v = [1, 2', 3), /TOML_VALUE_SYNTAX/);
  assert.throws(() => parseTomlValueAt('v = { a = 1, }', 3), /TOML_VALUE_SYNTAX/);
});

test('internal/toml: scanToml locates canonical block and rejects conflicts and syntax errors', () => {
  const valid = [
    'model = "gpt-5"',
    '',
    '[mcp_servers.agent-lark-ui]',
    'command = "agent-lark-mcp"',
    'args = []',
    'env = { AGENT_ENV_FILE = "/tmp/.env" }',
    '',
    '[other]',
    'enabled = true',
    '',
  ].join('\n');

  const result = scanToml(valid);
  assert.equal(result.blocks.length, 1);
  assert.equal(result.blocks[0].start, 2);
  assert.equal(result.blocks[0].end, 7);

  // Conflicting quoted table header
  assert.throws(
    () => scanToml('[mcp_servers."agent-lark-ui"]\ncommand = "x"\n'),
    (err) => err instanceof TomlScanError && err.code === 'MCP_SERVER_EXISTS',
  );

  // Conflicting dotted key assignment
  assert.throws(
    () => scanToml('mcp_servers.agent-lark-ui.command = "x"\n'),
    (err) => err instanceof TomlScanError && err.code === 'MCP_SERVER_EXISTS',
  );

  // Malformed value
  assert.throws(
    () => scanToml('bad = [unclosed\n'),
    (err) => err instanceof TomlScanError && err.code === 'INVALID_CLIENT_CONFIG',
  );
});
