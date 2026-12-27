import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DECISION_SEND_USAGE } from '../src/decision-send-cli.mjs';
import { MCP_TOOLS } from '../src/mcp/schemas.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_EXAMPLE_PATH = path.join(REPO_ROOT, '.env.example');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const DECISION_SEND_CLI_ARGS_SRC_PATH = path.join(REPO_ROOT, 'src', 'decision-send-cli-args.mjs');
const PROTOCOL_DOC_PATH = path.join(REPO_ROOT, 'docs', 'protocol.md');
const CONTRACT_DOC_PATHS = [
  'docs/protocol.md',
  'docs/INTEGRATIONS.md',
  'docs/QUICKSTART.md',
  'docs/AGENT-ONBOARDING.md',
  'skills/agent-lark-ui/SKILL.md',
];
const PROJECT_ENV_PREFIX_RE = /^(?:AGENT|FEISHU|LARK|ALLOWED|WEBHOOK|MEDIA|LOG)_[A-Z0-9_]+$/;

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
 * Recursively collect all `.mjs` source files under a directory.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function walkMjsFiles(dir) {
  /** @type {string[]} */
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkMjsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

/**
 * Extract every project-prefixed environment variable key actively read in a
 * source module across `raw('...')`, `getAny(['...'])`,
 * `env`/`fileVars`/`values`/`process.env` property or bracket accesses, and
 * `*_ENV` constant declarations.
 *
 * @param {string} source
 * @returns {string[]}
 */
function extractEnvKeysFromSource(source) {
  const keys = new Set();
  const addKey = (name) => {
    if (PROJECT_ENV_PREFIX_RE.test(name)) keys.add(name);
  };

  for (const match of source.matchAll(/\braw\(\s*['"]([A-Z0-9_]+)['"]\s*\)/g)) {
    addKey(match[1]);
  }
  for (const match of source.matchAll(/\bgetAny\(\s*\[([\s\S]*?)\]\s*\)/g)) {
    for (const literal of match[1].matchAll(/['"]([A-Z0-9_]+)['"]/g)) {
      addKey(literal[1]);
    }
  }
  for (const match of source.matchAll(/\b(?:process\.env|env|fileVars|values)\s*\??\.\s*([A-Z][A-Z0-9_]+)\b/g)) {
    addKey(match[1]);
  }
  for (const match of source.matchAll(
    /\b(?:process\.env|env|fileVars|values)\s*(?:\?\.\s*)?\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/g,
  )) {
    addKey(match[1]);
  }
  for (const match of source.matchAll(/\b(?:const|let|var)\s+[A-Z0-9_]+_ENV\s*=\s*['"]([A-Z0-9_]+)['"]/g)) {
    addKey(match[1]);
  }
  return [...keys].sort();
}

test('parity: .env.example covers every active project env variable read across src/**/*.mjs', () => {
  const envExample = fs.readFileSync(ENV_EXAMPLE_PATH, 'utf8');
  const sourceFiles = walkMjsFiles(SRC_DIR);
  assert.ok(sourceFiles.length > 0, 'Expected at least one .mjs file under src/');

  const discovered = new Set();
  for (const filePath of sourceFiles) {
    const source = fs.readFileSync(filePath, 'utf8');
    for (const key of extractEnvKeysFromSource(source)) {
      discovered.add(key);
    }
  }

  const allKeys = [...discovered].sort();
  assert.ok(allKeys.length >= 45, `Expected at least 45 project env keys across src/**/*.mjs, found ${allKeys.length}`);

  for (const expectedKey of [
    'AGENT_LARK_DEFAULT_TITLE',
    'AGENT_LARK_MCP_MAX_CONCURRENT_WAITERS',
    'AGENT_LARK_TEMPLATES_DIR',
    'AGENT_LARK_AUDIT_SALT',
    'AGENT_WEBHOOK_TIMEOUT_MS',
    'WEBHOOK_TIMEOUT_MS',
    'AGENT_WEBHOOK_MAX_RETRIES',
  ]) {
    assert.ok(discovered.has(expectedKey), `Expected env scanner to discover ${expectedKey} in src/**/*.mjs`);
  }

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

  // None of the primary contract docs claim CLI inbox ack omits the recalled bucket.
  const staleRecalledOmissionRe =
    /\bCLI\b[^\n.;]*\binbox ack\b[\s\S]{0,80}\b(?:omits?|currently\s+rebuilds\s+a\s+narrower)\b/i;
  for (const relPath of CONTRACT_DOC_PATHS) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.doesNotMatch(
      content,
      staleRecalledOmissionRe,
      `${relPath} must not claim CLI inbox ack omits the recalled bucket`,
    );
  }

  // docs/protocol.md documents wait_for_decision concurrency cap and TOO_MANY_WAITERS fields.
  assert.match(protocolDoc, /\bTOO_MANY_WAITERS\b/);
  assert.match(protocolDoc, /\bmax_concurrent_waiters\b/);
  assert.match(protocolDoc, /\bactive_waiters\b/);
  assert.match(protocolDoc, /\bAGENT_LARK_MCP_MAX_CONCURRENT_WAITERS\b/);

  // docs/protocol.md documents full 6-step resolveEnvFilePath precedence.
  assert.match(
    protocolDoc,
    /`--env-file`\s*>\s*`AGENT_ENV_FILE`\s*>\s*`FEISHU_ENV_FILE`\s*>\s*`FEISHU_BRIDGE_ENV_FILE`\s*>\s*`<cwd>\/\.env`\s*>\s*`<package>\/\.env`/,
  );
});
