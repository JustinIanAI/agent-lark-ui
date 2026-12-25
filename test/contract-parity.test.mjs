import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DECISION_SEND_USAGE } from '../src/decision-send-cli.mjs';
import { MCP_TOOLS } from '../src/mcp/schemas.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_EXAMPLE_PATH = path.join(REPO_ROOT, '.env.example');
const CONFIG_SRC_PATH = path.join(REPO_ROOT, 'src', 'config.mjs');
const REPLY_DELIVERY_SRC_PATH = path.join(REPO_ROOT, 'src', 'reply-delivery.mjs');
const DECISION_SEND_CLI_ARGS_SRC_PATH = path.join(REPO_ROOT, 'src', 'decision-send-cli-args.mjs');
const PROTOCOL_DOC_PATH = path.join(REPO_ROOT, 'docs', 'protocol.md');

/**
 * Extract all flag keys (`'--...'` or `'-...'`) from a named flag table object
 * (e.g. `const DECISION_VALUE_FLAGS = { ... };`).
 *
 * @param {string} source
 * @param {string} constName
 * @returns {string[]}
 */
function extractFlagTableKeys(source, constName) {
  const re = new RegExp(`const\\s+${constName}\\s*=\\s*\\{([\\s\\S]*?)\\n\\};`);
  const match = source.match(re);
  assert.ok(match, `Could not find ${constName} table in source`);
  return [...match[1].matchAll(/^\s*['"](-{1,2}[a-z0-9-]+)['"]\s*:/gm)].map((entry) => entry[1]);
}

/**
 * Extract every environment variable key actively read in `src/config.mjs`
 * (via `raw('...')`, `getAny(['...'])`, `env.KEY`, or `values.KEY`).
 *
 * @param {string} source
 * @returns {string[]}
 */
function extractConfigEnvKeys(source) {
  const keys = new Set();
  const isEnvKey = (name) => /^(?:AGENT|FEISHU|LARK|ALLOWED|WEBHOOK|MEDIA|LOG)_[A-Z0-9_]+$/.test(name);

  for (const match of source.matchAll(/\braw\(\s*['"]([A-Z0-9_]+)['"]\s*\)/g)) {
    if (isEnvKey(match[1])) keys.add(match[1]);
  }
  for (const match of source.matchAll(/\bgetAny\(\s*\[([\s\S]*?)\]\s*\)/g)) {
    for (const literal of match[1].matchAll(/['"]([A-Z0-9_]+)['"]/g)) {
      if (isEnvKey(literal[1])) keys.add(literal[1]);
    }
  }
  for (const match of source.matchAll(/\b(?:env|values)\s*\??\.\s*([A-Z][A-Z0-9_]+)\b/g)) {
    if (isEnvKey(match[1])) keys.add(match[1]);
  }
  return [...keys].sort();
}

test('parity: .env.example covers every active env variable parsed by src/config.mjs and src/reply-delivery.mjs', () => {
  const envExample = fs.readFileSync(ENV_EXAMPLE_PATH, 'utf8');
  const configSrc = fs.readFileSync(CONFIG_SRC_PATH, 'utf8');
  const replySrc = fs.readFileSync(REPLY_DELIVERY_SRC_PATH, 'utf8');

  const configKeys = extractConfigEnvKeys(configSrc);
  assert.ok(configKeys.length >= 40, `Expected at least 40 env keys from src/config.mjs, found ${configKeys.length}`);

  const extraActiveKeys = [];
  for (const match of replySrc.matchAll(/\b(?:env|fileVars)\s*\??\.\s*(AGENT_LARK_[A-Z0-9_]+)\b/g)) {
    extraActiveKeys.push(match[1]);
  }
  assert.ok(
    extraActiveKeys.includes('AGENT_LARK_DEFAULT_TITLE'),
    'Expected AGENT_LARK_DEFAULT_TITLE in reply-delivery',
  );

  const allKeys = [...new Set([...configKeys, ...extraActiveKeys])].sort();
  const missing = allKeys.filter((key) => !new RegExp(`\\b${key}\\b`).test(envExample));

  assert.deepEqual(missing, [], `.env.example is missing active env variable(s): ${missing.join(', ')}`);
});

test('parity: DECISION_SEND_USAGE documents every DECISION_VALUE_FLAGS and DECISION_BOOLEAN_FLAGS entry in src/decision-send-cli-args.mjs', () => {
  const cliSrc = fs.readFileSync(DECISION_SEND_CLI_ARGS_SRC_PATH, 'utf8');
  const valueFlags = extractFlagTableKeys(cliSrc, 'DECISION_VALUE_FLAGS');
  const booleanFlags = extractFlagTableKeys(cliSrc, 'DECISION_BOOLEAN_FLAGS');

  assert.ok(valueFlags.length > 0, 'Expected non-empty DECISION_VALUE_FLAGS');
  assert.ok(booleanFlags.length > 0, 'Expected non-empty DECISION_BOOLEAN_FLAGS');

  // Check options section (before "Examples:") so a flag appearing only in an
  // example line cannot mask an undocumented option.
  const optionsSection = DECISION_SEND_USAGE.split('\nExamples:\n')[0];
  const missingValueFlags = valueFlags.filter((flag) => !optionsSection.includes(flag));
  const missingBooleanFlags = booleanFlags.filter((flag) => !optionsSection.includes(flag));

  assert.deepEqual(
    missingValueFlags,
    [],
    `DECISION_SEND_USAGE options list is missing DECISION_VALUE_FLAGS: ${missingValueFlags.join(', ')}`,
  );
  assert.deepEqual(
    missingBooleanFlags,
    [],
    `DECISION_SEND_USAGE options list is missing DECISION_BOOLEAN_FLAGS: ${missingBooleanFlags.join(', ')}`,
  );
});

test('parity: MCP schemas and docs/protocol.md document runtime-root path containment, concurrent stdio, 8 ack buckets, and env-file precedence', () => {
  const protocolDoc = fs.readFileSync(PROTOCOL_DOC_PATH, 'utf8');

  // Every store_path and feed_dedup.file_path schema property documents runtime-root containment.
  for (const tool of MCP_TOOLS) {
    const props = /** @type {Record<string, any>} */ (tool.inputSchema?.properties ?? {});
    if (props.store_path) {
      assert.match(
        props.store_path.description ?? '',
        /runtime root/i,
        `${tool.name}.store_path description must document runtime-root containment`,
      );
    }
    if (props.feed_dedup?.properties?.file_path) {
      const feedDedupDesc = props.feed_dedup.properties.file_path.description ?? props.feed_dedup.description ?? '';
      assert.match(
        feedDedupDesc,
        /runtime root/i,
        `${tool.name}.feed_dedup description must document runtime-root containment for file_path`,
      );
    }
  }

  // docs/protocol.md documents concurrent stdio dispatch and notifications/cancelled.
  assert.match(protocolDoc, /runMcpStdio.*dispatches newline-delimited JSON-RPC[\s\S]*?concurrently/i);
  assert.match(protocolDoc, /notifications\/cancelled/);
  assert.doesNotMatch(protocolDoc, /runMcpStdio handles newline-delimited JSON-RPC messages sequentially/);

  // docs/protocol.md documents runtime-root path containment.
  assert.match(protocolDoc, /MCP runtime-root path containment/);

  // docs/protocol.md documents all 8 inbox ack buckets including recalled consistently across CLI/MCP/core.
  assert.match(
    protocolDoc,
    /\{ok,\s*acked,\s*already_acked,\s*received,\s*in_flight,\s*dead_letter,\s*recalled,\s*unknown,\s*errors\}/,
  );
  assert.doesNotMatch(protocolDoc, /CLI `agent-lark-ui inbox ack` currently rebuilds a narrower/);

  // docs/protocol.md documents full 6-step resolveEnvFilePath precedence.
  assert.match(
    protocolDoc,
    /`--env-file`\s*>\s*`AGENT_ENV_FILE`\s*>\s*`FEISHU_ENV_FILE`\s*>\s*`FEISHU_BRIDGE_ENV_FILE`\s*>\s*`<cwd>\/\.env`\s*>\s*`<package>\/\.env`/,
  );
});
