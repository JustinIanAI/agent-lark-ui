import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { RULES, runGuard } from '../scripts/user-docs-onboarding-guard.mjs';

const GUARD = fileURLToPath(
  new URL('../scripts/user-docs-onboarding-guard.mjs', import.meta.url),
);
const GUARD_SOURCE = fileURLToPath(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const VERSION = '1.1.0';
const TARBALL = `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v${VERSION}.tar.gz`;
const STALE_VERSION = ['0', '9', '1'].join('.');
const STALE_VERSION_2 = ['0', '9', '2'].join('.');
const STALE_TOKEN = `v${STALE_VERSION}`;
const STALE_TOKEN_2 = `v${STALE_VERSION_2}`;
const PUBLISHED_FORBIDDEN = [
  'not yet published on the npm registry',
  'registry install is planned',
  'registry installation is planned',
  'not on npm yet',
];

const TERMS_EN = [
  'Attention Fragmentation',
  'Extraneous Cognitive Load',
  'Attentional Guidance',
  'Attentional Focus',
  'Human-Centered Information Presentation',
];
const TERMS_ZH = [
  '注意力碎片化',
  '外在认知负荷',
  '注意力引导',
  '注意力聚焦',
  '以人为中心的信息呈现',
];
const TEMPLATES = [
  'pr-review',
  'contract-change',
  'tech-decision',
  'execution-blocked',
  'info-request',
  'resource-coordination',
  'risk-authorization',
  'release-approval',
];
const BINS = [
  'agent-lark-send',
  'agent-lark-reply',
  'agent-lark-bridge',
  'agent-lark-image',
  'agent-lark-table',
  'agent-lark-mcp',
];
const EXTERNAL_TOKENS = [
  'contract-change',
  'tech-decision',
  '--list-templates',
  '--template-file',
  '--templates-dir',
  'AGENT_LARK_TEMPLATES_DIR',
  'template_schema_version',
  'minimal_example',
  'TEMPLATE_NAME_CONFLICT',
  'TEMPLATE_PATH_UNSAFE',
  'INVALID_EXTERNAL_TEMPLATE',
  'O_NOFOLLOW',
  'O_NONBLOCK',
  'realpathSync',
  'fstatSync',
  '262144',
  'ExternalTemplateLoadError',
  'allow_input: false',
  'MISSING_REQUIRED_EVIDENCE',
  'scrub',
];
const LIMITATION_TOKENS = [
  `v${VERSION}`,
  'agent-lark-bridge',
  'AGENT_WEBHOOK_URL',
  'wait_for_decision',
  'FEISHU_CHAT_ID',
  '--chat-id',
  'FEISHU_DOMAIN',
  'open.feishu.cn',
];
const LIMITATIONS_HEADING = `## Current limitations (v${VERSION})`;
const SCOPES_MINIMAL = ['im:message:send_as_bot'];
const SCOPES_FULL = [
  'im:message.group_at_msg:readonly',
  'im:message.group_msg',
  'im:message.p2p_msg:readonly',
  'im:message.reactions:read',
  'im:message.reactions:write_only',
  'im:message:readonly',
  'im:message:send_as_bot',
  'im:resource',
];
const QUICKSTART_HEADINGS = [
  '## Prerequisites',
  '## Install, upgrade, and uninstall',
  '## Feishu app and permissions',
  '## Create the .env file',
  '## Offline verification (--dry-run)',
  '## Send your first live Card 2.0',
  '## Run the bridge',
  LIMITATIONS_HEADING,
  '## Troubleshooting',
];

const MINIMAL_JSON = `${JSON.stringify({ scopes: { tenant: SCOPES_MINIMAL, user: [] } }, null, 2)}\n`;
const FULL_JSON = `${JSON.stringify({ scopes: { tenant: SCOPES_FULL, user: [] } }, null, 2)}\n`;

function makePackageJson(overrides = {}) {
  return `${JSON.stringify(
    {
      name: 'agent-lark-ui',
      version: VERSION,
      files: [
        'src',
        'bin',
        'docs',
        'examples',
        'skills',
        'CHANGELOG.md',
        'README.md',
        'LICENSE',
        '.env.example',
      ],
      scripts: {
        test: 'node --test test/*.test.mjs',
        'check:leaks': 'node scripts/check-leaks.mjs',
        'check:docs-onboarding': 'node scripts/user-docs-onboarding-guard.mjs',
      },
      dependencies: { '@larksuiteoapi/node-sdk': '^1.46.0' },
      ...overrides,
    },
    null,
    2,
  )}\n`;
}

function makeReadme() {
  return [
    '# agent-lark-ui',
    '',
    'Feishu decision UI toolkit for AI agents.',
    '',
    '## Why this exists — Human-Centered Information Presentation',
    '',
    '| Layer | English | Chinese |',
    '| --- | --- | --- |',
    `| Problem | ${TERMS_EN[0]} | ${TERMS_ZH[0]} |`,
    `| Theory | ${TERMS_EN[1]} | ${TERMS_ZH[1]} |`,
    `| Design means | ${TERMS_EN[2]} | ${TERMS_ZH[2]} |`,
    `| Design goal | ${TERMS_EN[3]} | ${TERMS_ZH[3]} |`,
    `| Overall philosophy | ${TERMS_EN[4]} | ${TERMS_ZH[4]} |`,
    '',
    `## What ships in v${VERSION}`,
    '',
    '- Card 2.0 decision cards',
    '- Compositional UI Runtime',
    '- Durable Inbound Delivery',
    '- MCP server and CLI entrypoints',
    `- Templates: ${TEMPLATES.join(', ')}`,
    `- Bins: ${BINS.join(', ')}`,
    '',
    '## Install',
    '',
    '- Registry install: `npm install -g agent-lark-ui`',
    '- One-off run: `npx --yes --package agent-lark-ui -- agent-lark-send --help`',
    `- Tag-tarball fallback: \`npm install -g ${TARBALL}\``,
    `- Pinned tarball npx: \`npx --yes --package ${TARBALL} -- agent-lark-send --help\``,
    '',
    '## Configure the env file',
    '',
    'Set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` or pass `--env-file /absolute/path/to/agent-lark-ui.env`.',
    'A `.env` in the current directory is not read. Copy the shipped `.env.example` from the installed package and run `chmod 600`.',
    '',
    '## Five-minute quick start',
    '',
    '```sh',
    'agent-lark-send --request - --dry-run --json <<\'JSON\'',
    '{"request_id":"req_example_001"}',
    'JSON',
    '```',
    '',
    'Sample values: `cli_xxxxxxxxxxxxxxxx`, `your_app_secret_here`, `oc_example_chat_001`.',
    '',
    '## Documentation map',
    '',
    '- [docs/QUICKSTART.md](docs/QUICKSTART.md)',
    '- [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)',
    '- [docs/AGENT-ONBOARDING.md](docs/AGENT-ONBOARDING.md)',
    '- [docs/permissions/feishu-minimal-send.json](docs/permissions/feishu-minimal-send.json)',
    '- [docs/permissions/feishu-full-bridge.json](docs/permissions/feishu-full-bridge.json)',
    '',
    '## CLI reference',
    '',
    BINS.map((bin) => `- \`${bin} --help\``).join('\n'),
    '',
    '## MCP server',
    '',
    '`agent-lark-mcp` exposes the ten tools described in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).',
    '',
    '## External templates (declarative JSON v1) security',
    '',
    'Paths reject NUL/C0/DEL controls. External-template tokens:',
    '',
    `- ${EXTERNAL_TOKENS.join(' · ')}`,
    '',
    '## Configuration',
    '',
    '| Variable | Purpose |',
    '| --- | --- |',
    '| `AGENT_LARK_DEFAULT_TITLE` | Fallback reply title (default 通知). |',
    '| `AGENT_ENV_FILE` | Explicit env file path; `--env-file` also wins on CLI tools. |',
    '',
    LIMITATIONS_HEADING,
    '',
    `- Published \`v${VERSION}\` on the npm registry; \`agent-lark-bridge\` default mode still needs a reachable \`AGENT_WEBHOOK_URL\`.`,
    '- Zero-webhook local HITL uses the MCP `wait_for_decision` tool.',
    '- `FEISHU_CHAT_ID` is only an optional default; an explicit `--chat-id` always wins.',
    '- `FEISHU_DOMAIN` defaults to `feishu` (`open.feishu.cn`) and accepts `lark`.',
    '',
    '## Repository layout',
    '',
    '```text',
    'bin/',
    'src/',
    'docs/',
    '```',
    '',
    '## Development and tests',
    '',
    'Run `npm test`, `npm run check:leaks`, `npm run check:docs-onboarding`, `npm run send`, `npm run start`.',
    '',
    '## License',
    '',
    'MIT',
    '',
  ].join('\n');
}

function makeQuickstart() {
  return [
    '# Quickstart',
    '',
    '## Prerequisites',
    '',
    'Node.js >= 22; a Feishu self-built app with the Bot capability; a target chat id such as `oc_example_chat_001`; `ALLOWED_USER_IDS` open_id.',
    '',
    '## Install, upgrade, and uninstall',
    '',
    `- Registry install: \`npm install -g agent-lark-ui\` (v${VERSION})`,
    '- One-off run: `npx --yes --package agent-lark-ui -- agent-lark-send --help`',
    `- Tag-tarball fallback: \`npm install -g ${TARBALL}\``,
    `- Pinned tarball npx: \`npx --yes --package ${TARBALL} -- agent-lark-send --help\``,
    '- Upgrade with `npm install -g agent-lark-ui@latest`; uninstall with `npm uninstall -g agent-lark-ui`.',
    '',
    '## Feishu app and permissions',
    '',
    'Import `docs/permissions/feishu-minimal-send.json` or `docs/permissions/feishu-full-bridge.json`.',
    `Scopes: ${SCOPES_FULL.map((scope) => `\`${scope}\``).join(', ')}.`,
    'Canonical reaction scopes: `im:message.reactions:write_only`, `im:message.reactions:read`. Image upload uses `im:resource`.',
    '',
    '## Create the .env file',
    '',
    '`cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env`',
    '`chmod 600 /absolute/path/to/agent-lark-ui.env`',
    'Set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` or pass `--env-file /absolute/path/to/agent-lark-ui.env`; a cwd `.env` is not read.',
    'Fill `LARK_APP_ID`, `LARK_APP_SECRET`, `AGENT_WEBHOOK_URL`, `ALLOWED_USER_IDS`, `AGENT_LARK_INBOUND_INBOX_DIR`.',
    '',
    '## Offline verification (--dry-run)',
    '',
    '`agent-lark-send --request - --dry-run --json <<\'JSON\'`',
    '',
    '## Send your first live Card 2.0',
    '',
    '`agent-lark-send --request - --chat-id oc_example_chat_001 --json <<\'JSON\'`',
    '',
    '## Run the bridge',
    '',
    '`AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-bridge` requires `AGENT_WEBHOOK_URL`.',
    'Optional Durable Inbound Delivery: `AGENT_LARK_INBOUND_INBOX_DIR`.',
    '',
    LIMITATIONS_HEADING,
    '',
    `- Published \`v${VERSION}\` on the npm registry; \`agent-lark-bridge\` default mode still needs a reachable \`AGENT_WEBHOOK_URL\`.`,
    '- Zero-webhook local HITL uses the MCP `wait_for_decision` tool.',
    '- `FEISHU_CHAT_ID` is only an optional default; an explicit `--chat-id` always wins.',
    '- `FEISHU_DOMAIN` defaults to `feishu` (`open.feishu.cn`) and accepts `lark`.',
    '',
    '## Troubleshooting',
    '',
    '- Env file not found: the explicit `--env-file` path does not exist.',
    '- Missing credentials: set `AGENT_ENV_FILE`.',
    '',
  ].join('\n');
}

function makeIntegrations() {
  return [
    '# Integrations',
    '',
    '## Before you start',
    '',
    'Install from the npm registry with `npm install -g agent-lark-ui`, or use the pinned tarball fallback.',
    `Launch the stdio server with \`npx --yes --package agent-lark-ui -- agent-lark-mcp\` or \`npx --yes --package ${TARBALL} -- agent-lark-mcp\`.`,
    'Create the env file with `chmod 600` and set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env`.',
    '',
    '## Codex CLI',
    '',
    `\`codex mcp add agent-lark-ui --env AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env -- npx --yes --package ${TARBALL} -- agent-lark-mcp\``,
    '',
    'In `~/.codex/config.toml`:',
    '',
    '```toml',
    '[mcp_servers.agent-lark-ui]',
    'command = "npx"',
    `args = ["--package", "${TARBALL}", "agent-lark-mcp"]`,
    'env = { AGENT_ENV_FILE = "/absolute/path/to/agent-lark-ui.env" }',
    '```',
    '',
    '## Claude Code',
    '',
    `\`claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env -- npx --package ${TARBALL} agent-lark-mcp\``,
    '',
    'Project `.mcp.json`:',
    '',
    '```json',
    '{ "mcpServers": { "agent-lark-ui": { "command": "npx", "args": ["--package", "` + TARBALL + `", "agent-lark-mcp"], "env": { "AGENT_ENV_FILE": "/absolute/path/to/agent-lark-ui.env" } } } }',
    '```',
    '',
    '## Cursor and other stdio MCP clients',
    '',
    '`~/.cursor/mcp.json` uses the same `mcpServers` entry.',
    '',
    '## Install the agent skill',
    '',
    'Copy or symlink `skills/agent-lark-ui` into the client skills directory; `SKILL.md` is the routing index.',
    '',
    '## Run the bridge persistently',
    '',
    '`agent-lark-bridge` needs `AGENT_ENV_FILE` and a reachable `AGENT_WEBHOOK_URL`. On Linux with systemd use `systemd --user`; on macOS use your preferred user-level process supervisor.',
    '',
    '## Troubleshooting',
    '',
    '- Missing `AGENT_ENV_FILE` in the client env block.',
    '',
  ].join('\n');
}

function makeAgentOnboarding() {
  return [
    '# Agent Onboarding',
    '',
    '## What this guide is for',
    '',
    `Install the published \`v${VERSION}\` release with \`npm install -g agent-lark-ui\`, or use the pinned tarball ${TARBALL}.`,
    '',
    '## For Human',
    '',
    '```text',
    'Ask me only for FEISHU_APP_ID, FEISHU_APP_SECRET, and FEISHU_CHAT_ID.',
    'Write the app credentials into /absolute/path/to/agent-lark-ui.env with chmod 600.',
    'Never echo secrets. Use AGENT_ENV_FILE. Run agent-lark-send --dry-run first.',
    'Show the live command with --chat-id and wait for explicit confirmation before sending.',
    '```',
    '',
    '## For Agent',
    '',
    '- Use `agent-lark-send --dry-run` (CLI) or `dry_run` (MCP `agent-lark-mcp`) first.',
    '- Use `npx --yes --package agent-lark-ui -- agent-lark-send` when not globally installed.',
    `- Install via \`npm install -g agent-lark-ui\` or the pinned tarball ${TARBALL}.`,
    `- Pass \`--chat-id\`; \`FEISHU_DOMAIN\` defaults to \`feishu\` and accepts \`lark\` in v${VERSION}.`,
    '',
    '## Safety rules',
    '',
    '- never echo `FEISHU_APP_SECRET`.',
    '',
    '## Expected outputs',
    '',
    `- Installed version (${VERSION}) and dry-run result.`,
    '',
  ].join('\n');
}

function writeFile(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function makeValidRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-onboarding-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(root, 'package.json', makePackageJson());
  writeFile(root, 'README.md', makeReadme());
  writeFile(root, 'docs/QUICKSTART.md', makeQuickstart());
  writeFile(root, 'docs/INTEGRATIONS.md', makeIntegrations());
  writeFile(root, 'docs/AGENT-ONBOARDING.md', makeAgentOnboarding());
  writeFile(root, 'docs/permissions/feishu-minimal-send.json', MINIMAL_JSON);
  writeFile(root, 'docs/permissions/feishu-full-bridge.json', FULL_JSON);
  return root;
}

function readRel(root, rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function edit(root, rel, transform) {
  const file = path.join(root, rel);
  const before = fs.readFileSync(file, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, `mutation must change ${rel}`);
  fs.writeFileSync(file, after, 'utf8');
}

function append(root, rel, text) {
  edit(root, rel, (source) => `${source}\n${text}\n`);
}

function replaceAll(root, rel, needle, replacement) {
  edit(root, rel, (source) => source.split(needle).join(replacement));
}

function removeLine(root, rel, lineText) {
  edit(root, rel, (source) =>
    source
      .split('\n')
      .filter((line) => line !== lineText)
      .join('\n'),
  );
}

function mutateLimitationsBody(root, rel, transform) {
  edit(root, rel, (source) => {
    const lines = source.split('\n');
    const start = lines.indexOf(LIMITATIONS_HEADING);
    assert.notEqual(start, -1, 'fixture must contain the limitations heading');
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index += 1) {
      if (lines[index].startsWith('## ')) {
        end = index;
        break;
      }
    }
    const body = lines.slice(start, end).join('\n');
    const nextBody = transform(body);
    assert.notEqual(nextBody, body, 'mutation must change the limitations section');
    return [...lines.slice(0, start), ...nextBody.split('\n'), ...lines.slice(end)].join('\n');
  });
}

function sortedUnique(values) {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function spawnGuard(args, options = {}) {
  const result = spawnSync(process.execPath, [GUARD, ...args], {
    encoding: 'utf8',
    ...options,
  });
  let json = null;
  if (result.stdout) {
    try {
      json = JSON.parse(result.stdout);
    } catch {
      json = null;
    }
  }
  return { result, json };
}

function expectExactRules(t, root, expectedRules) {
  const expected = sortedUnique(expectedRules);
  const direct = runGuard({ root });
  assert.equal(direct.ok, expected.length === 0);
  assert.deepEqual(sortedUnique(direct.findings.map((finding) => finding.rule)), expected);
  assert.equal(direct.findings.length, direct.summary.findings);

  const { result, json } = spawnGuard(['--root', root, '--json']);
  assert.equal(result.status, expected.length === 0 ? 0 : 1, result.stderr);
  assert.ok(json, `guard --json output must parse: ${result.stdout}`);
  assert.equal(json.ok, expected.length === 0);
  assert.deepEqual(sortedUnique(json.findings.map((finding) => finding.rule)), expected);
  return { direct, json };
}

function expectRulesInclude(t, root, requiredRules) {
  const required = sortedUnique(requiredRules);
  const direct = runGuard({ root });
  assert.equal(direct.ok, false);
  const codes = sortedUnique(direct.findings.map((finding) => finding.rule));
  for (const rule of required) {
    assert.ok(codes.includes(rule), `expected rule ${rule}; got ${codes.join(', ')}`);
  }

  const { result, json } = spawnGuard(['--root', root, '--json']);
  assert.equal(result.status, 1);
  assert.ok(json);
  assert.equal(json.ok, false);
  const spawnCodes = sortedUnique(json.findings.map((finding) => finding.rule));
  for (const rule of required) {
    assert.ok(spawnCodes.includes(rule), `expected spawn rule ${rule}; got ${spawnCodes.join(', ')}`);
  }
  return { direct, json };
}

function marker(...fragments) {
  return fragments.join('');
}

// 1. Valid root and rule registry

test('valid fixture root passes with exit 0, ok true, and no findings', (t) => {
  const root = makeValidRoot(t);
  const { direct, json } = expectExactRules(t, root, []);
  assert.deepEqual(direct.findings, []);
  assert.deepEqual(json.findings, []);
  assert.equal(direct.root, root);
  assert.equal(json.root, root);
  assert.equal(direct.summary.filesChecked, 7);
  assert.equal(json.summary.rules, RULES.length);
  const lockedRules = [
    'R1_FILE_MISSING',
    'R1_JSON_INVALID',
    'R1_SCHEMA',
    'R1_SCOPE_SET',
    'R2_TERM_MISSING',
    'R2_TOKEN_MISSING',
    'R2_HEADING_ORDER',
    'R2_CONFIG_TABLE',
    'R2_FORBIDDEN_TOKEN',
    'R2_LIMITATIONS_MISSING',
    'R3_NODE_BIN',
    'R3_CP_ENV',
    'R3_SAMPLE_PATH',
    'R3_REGISTRY_INSTALL',
    'R3_TARBALL_URL',
    'R3_ENV_FLAG',
    'R4_FORBIDDEN',
    'R4_HOME_PATH',
    'R4_SECRET',
    'R5_PACKAGING',
    'R6_VERSION_DRIFT',
    'R7_NPM_SCRIPT',
    'R2_UNPUBLISHED_CLAIM',
  ];
  assert.equal(RULES.length, 23, 'exact 23-rule lock');
  assert.equal(new Set(RULES).size, 23, 'rule IDs must be unique');
  for (const code of lockedRules) {
    assert.ok(RULES.includes(code), `RULES must include ${code}`);
  }
  for (const code of RULES) {
    assert.ok(lockedRules.includes(code), `unexpected rule in RULES: ${code}`);
  }
});

// 2. R1 required files

test('R1: each required artifact removed yields R1_FILE_MISSING', (t) => {
  const files = [
    'README.md',
    'docs/QUICKSTART.md',
    'docs/INTEGRATIONS.md',
    'docs/AGENT-ONBOARDING.md',
    'docs/permissions/feishu-minimal-send.json',
    'docs/permissions/feishu-full-bridge.json',
  ];
  for (const rel of files) {
    const root = makeValidRoot(t);
    fs.rmSync(path.join(root, rel));
    expectExactRules(t, root, ['R1_FILE_MISSING']);
  }
});

test('R1: empty required artifact is treated as missing', (t) => {
  const root = makeValidRoot(t);
  writeFile(root, 'docs/INTEGRATIONS.md', '   \n');
  expectExactRules(t, root, ['R1_FILE_MISSING']);
});

// 3. R1 invalid permission JSON

test('R1: invalid permission JSON yields R1_JSON_INVALID', (t) => {
  for (const rel of [
    'docs/permissions/feishu-minimal-send.json',
    'docs/permissions/feishu-full-bridge.json',
  ]) {
    const root = makeValidRoot(t);
    writeFile(root, rel, '{ "scopes": ');
    expectExactRules(t, root, ['R1_JSON_INVALID']);
  }
});

// 4. R1 schema violations

test('R1: permission schema violations yield R1_SCHEMA', (t) => {
  const rel = 'docs/permissions/feishu-minimal-send.json';
  const mutations = [
    (value) => ({ ...value, extra: true }),
    () => ({ tenant: ['im:message:send_as_bot'], user: [] }),
    () => ({ scopes: { tenant: ['im:message:send_as_bot'] } }),
    () => ({ scopes: { user: [] } }),
    () => ({ scopes: { tenant: 'im:message:send_as_bot', user: [] } }),
    () => ({ scopes: { tenant: ['im:message:send_as_bot'], user: 'none' } }),
    () => ({ scopes: { tenant: [], user: [] } }),
    () => ({ scopes: { tenant: ['im:message:send_as_bot'], user: ['im:message:readonly'] } }),
    () => ({ scopes: { tenant: [123], user: [] } }),
    () => ({ scopes: { tenant: ['im:message:send_as_bot', 'im:message:send_as_bot'], user: [] } }),
    () => ({ scopes: { tenant: ['not-a-scope'], user: [] } }),
    () => ({ scopes: { tenant: ['IM:BAD'], user: [] } }),
  ];
  for (const mutate of mutations) {
    const root = makeValidRoot(t);
    const current = JSON.parse(MINIMAL_JSON);
    writeFile(root, rel, `${JSON.stringify(mutate(current), null, 2)}\n`);
    expectExactRules(t, root, ['R1_SCHEMA']);
  }
});

// 5. R1 scope set

test('R1: wrong minimal and full scope sets or reversed order yield R1_SCOPE_SET', (t) => {
  {
    const root = makeValidRoot(t);
    writeFile(
      root,
      'docs/permissions/feishu-minimal-send.json',
      `${JSON.stringify(
        { scopes: { tenant: ['im:message:send_as_bot', 'im:message:readonly'], user: [] } },
        null,
        2,
      )}\n`,
    );
    expectExactRules(t, root, ['R1_SCOPE_SET']);
  }
  {
    const root = makeValidRoot(t);
    writeFile(
      root,
      'docs/permissions/feishu-full-bridge.json',
      `${JSON.stringify(
        { scopes: { tenant: SCOPES_FULL.slice(1), user: [] } },
        null,
        2,
      )}\n`,
    );
    expectExactRules(t, root, ['R1_SCOPE_SET']);
  }
  {
    const root = makeValidRoot(t);
    writeFile(
      root,
      'docs/permissions/feishu-full-bridge.json',
      `${JSON.stringify(
        { scopes: { tenant: [...SCOPES_FULL].reverse(), user: [] } },
        null,
        2,
      )}\n`,
    );
    expectExactRules(t, root, ['R1_SCOPE_SET']);
  }
});

// 6. R2 terminology and README tokens

test('R2: removing each of the ten terminology terms yields R2_TERM_MISSING', (t) => {
  for (const term of [...TERMS_EN, ...TERMS_ZH]) {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', term, 'TERM_REMOVED');
    expectExactRules(t, root, ['R2_TERM_MISSING']);
  }
});

test('R2: removing README capability, template, bin, or link tokens yields R2_TOKEN_MISSING', (t) => {
  const samples = [
    'Card 2.0',
    'Compositional UI Runtime',
    'Durable Inbound Delivery',
    'MCP',
    'CLI',
    'pr-review',
    'contract-change',
    'tech-decision',
    'execution-blocked',
    'info-request',
    'resource-coordination',
    'risk-authorization',
    'release-approval',
    'agent-lark-send',
    'agent-lark-reply',
    'agent-lark-bridge',
    'agent-lark-image',
    'agent-lark-table',
    'agent-lark-mcp',
    'docs/QUICKSTART.md',
    'docs/INTEGRATIONS.md',
    'docs/AGENT-ONBOARDING.md',
    'docs/permissions/feishu-minimal-send.json',
    'docs/permissions/feishu-full-bridge.json',
  ];
  for (const token of samples) {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', token, 'TOKEN_REMOVED');
    const expected = LIMITATION_TOKENS.includes(token)
      ? ['R2_LIMITATIONS_MISSING', 'R2_TOKEN_MISSING']
      : ['R2_TOKEN_MISSING'];
    expectExactRules(t, root, expected);
  }
});

test('R2: QUICKSTART required tokens removed yield R2_TOKEN_MISSING', (t) => {
  const samples = [
    ...SCOPES_FULL,
    'permissions/feishu-minimal-send.json',
    'permissions/feishu-full-bridge.json',
    'im:message.reactions:write_only',
    'im:message.reactions:read',
    'im:resource',
    'chmod 600',
    '--dry-run',
    '--chat-id',
    'AGENT_WEBHOOK_URL',
    'ALLOWED_USER_IDS',
    'AGENT_LARK_INBOUND_INBOX_DIR',
  ];
  for (const token of samples) {
    const root = makeValidRoot(t);
    replaceAll(root, 'docs/QUICKSTART.md', token, 'TOKEN_REMOVED');
    const expected = LIMITATION_TOKENS.includes(token)
      ? ['R2_LIMITATIONS_MISSING', 'R2_TOKEN_MISSING']
      : ['R2_TOKEN_MISSING'];
    expectExactRules(t, root, expected);
  }
});

test('R2: removing each locked QUICKSTART heading yields R2_TOKEN_MISSING', (t) => {
  for (const heading of QUICKSTART_HEADINGS) {
    const root = makeValidRoot(t);
    removeLine(root, 'docs/QUICKSTART.md', heading);
    const { direct } = expectRulesInclude(t, root, ['R2_TOKEN_MISSING']);
    assert.ok(direct.findings.every((finding) => finding.file === 'docs/QUICKSTART.md'));
    if (heading === LIMITATIONS_HEADING) {
      assert.ok(
        direct.findings.some((finding) => finding.rule === 'R2_LIMITATIONS_MISSING'),
        'limitations heading removal must also yield R2_LIMITATIONS_MISSING',
      );
    } else {
      assert.deepEqual(
        sortedUnique(direct.findings.map((finding) => finding.rule)),
        ['R2_TOKEN_MISSING'],
      );
    }
  }
});

test('R2: swapping two locked QUICKSTART headings yields exactly R2_HEADING_ORDER', (t) => {
  const root = makeValidRoot(t);
  edit(root, 'docs/QUICKSTART.md', (source) => {
    const lines = source.split('\n');
    const first = lines.indexOf(QUICKSTART_HEADINGS[0]);
    const last = lines.indexOf(QUICKSTART_HEADINGS[QUICKSTART_HEADINGS.length - 1]);
    [lines[first], lines[last]] = [lines[last], lines[first]];
    return lines.join('\n');
  });
  expectExactRules(t, root, ['R2_HEADING_ORDER']);
});

test('R2: removing the limitations heading from README yields R2_LIMITATIONS_MISSING', (t) => {
  const root = makeValidRoot(t);
  removeLine(root, 'README.md', LIMITATIONS_HEADING);
  expectExactRules(t, root, ['R2_LIMITATIONS_MISSING']);
});

test('R2: removing each limitation token from the limitations section yields R2_LIMITATIONS_MISSING', (t) => {
  for (const rel of ['README.md', 'docs/QUICKSTART.md']) {
    for (const token of LIMITATION_TOKENS) {
      const root = makeValidRoot(t);
      mutateLimitationsBody(root, rel, (body) => body.split(token).join('REMOVED_LIMIT_TOKEN'));
      expectRulesInclude(t, root, ['R2_LIMITATIONS_MISSING']);
    }
  }
});

test('R2: moving a limitation token outside the limitations section fails', (t) => {
  const root = makeValidRoot(t);
  mutateLimitationsBody(root, 'README.md', (body) => body.split('wait_for_decision').join(''));
  edit(root, 'README.md', (source) => `${source}\nMention of wait_for_decision outside the limitations section.\n`);
  expectExactRules(t, root, ['R2_LIMITATIONS_MISSING']);
});

test('R2: INTEGRATIONS and AGENT-ONBOARDING required tokens removed yield R2_TOKEN_MISSING', (t) => {
  const integrationsTokens = [
    'codex mcp add',
    '~/.codex/config.toml',
    'claude mcp add',
    '.mcp.json',
    'mcpServers',
    '~/.cursor/mcp.json',
    'AGENT_ENV_FILE',
    'agent-lark-mcp',
    'agent-lark-bridge',
    'systemd',
    'SKILL.md',
    TARBALL,
  ];
  for (const token of integrationsTokens) {
    const root = makeValidRoot(t);
    replaceAll(root, 'docs/INTEGRATIONS.md', token, 'TOKEN_REMOVED');
    expectExactRules(t, root, ['R2_TOKEN_MISSING']);
  }

  const onboardingTokens = [
    '## For Human',
    '## For Agent',
    'FEISHU_APP_ID',
    'FEISHU_APP_SECRET',
    'FEISHU_CHAT_ID',
    'AGENT_ENV_FILE',
    '--dry-run',
    'dry_run',
    '--chat-id',
    'chmod 600',
    'agent-lark-send',
    'agent-lark-mcp',
    TARBALL,
  ];
  for (const token of onboardingTokens) {
    const root = makeValidRoot(t);
    replaceAll(root, 'docs/AGENT-ONBOARDING.md', token, 'TOKEN_REMOVED');
    expectExactRules(t, root, ['R2_TOKEN_MISSING']);
  }

  for (const phrase of [
    'never echo',
    'explicit confirmation',
    'npm install -g agent-lark-ui',
    `v${VERSION}`,
    'FEISHU_DOMAIN',
  ]) {
    const root = makeValidRoot(t);
    edit(root, 'docs/AGENT-ONBOARDING.md', (source) => {
      const pattern = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      return source.replace(pattern, 'PHRASE_REMOVED');
    });
    expectExactRules(t, root, ['R2_TOKEN_MISSING']);
  }
});

// 9. R2 README preservation invariants

test('R2 README preservation: missing Configuration heading, row, or 通知 yields exactly R2_CONFIG_TABLE', (t) => {
  {
    const root = makeValidRoot(t);
    removeLine(root, 'README.md', '## Configuration');
    expectExactRules(t, root, ['R2_CONFIG_TABLE']);
  }
  {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', '| `AGENT_LARK_DEFAULT_TITLE` |', '| REMOVED_ROW |');
    expectExactRules(t, root, ['R2_CONFIG_TABLE']);
  }
  {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', '通知', 'DEFAULT_TITLE');
    expectExactRules(t, root, ['R2_CONFIG_TABLE']);
  }
});

test('R2 README preservation: NUL/C0/C1 yields exactly R2_FORBIDDEN_TOKEN', (t) => {
  const root = makeValidRoot(t);
  append(root, 'README.md', 'Do not say NUL/C0/C1 here.');
  expectExactRules(t, root, ['R2_FORBIDDEN_TOKEN']);
});

test('R2 README preservation: removing NUL/C0/DEL or each external-template token yields R2_TOKEN_MISSING', (t) => {
  for (const token of ['NUL/C0/DEL', ...EXTERNAL_TOKENS]) {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', token, 'TOKEN_REMOVED');
    expectExactRules(t, root, ['R2_TOKEN_MISSING']);
  }
});

// 10. R3 broken commands

test('R3: node bin/ injected into any user doc yields R3_NODE_BIN', (t) => {
  for (const rel of [
    'README.md',
    'docs/QUICKSTART.md',
    'docs/INTEGRATIONS.md',
    'docs/AGENT-ONBOARDING.md',
  ]) {
    const root = makeValidRoot(t);
    append(root, rel, 'node bin/agent-lark-send.mjs --dry-run');
    expectExactRules(t, root, ['R3_NODE_BIN']);
  }
});

test('R3: bare cp .env.example .env fails while the installed-package copy passes', (t) => {
  {
    const root = makeValidRoot(t);
    append(root, 'docs/QUICKSTART.md', 'cp .env.example .env');
    expectExactRules(t, root, ['R3_CP_ENV']);
  }
  {
    const root = makeValidRoot(t);
    expectExactRules(t, root, []);
    append(
      root,
      'docs/QUICKSTART.md',
      'cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env',
    );
    expectExactRules(t, root, []);
  }
});

test('R3: clone-relative --request/--table examples paths yield exactly R3_SAMPLE_PATH', (t) => {
  {
    const root = makeValidRoot(t);
    append(root, 'docs/QUICKSTART.md', 'agent-lark-send --request examples/single-choice-request.json --dry-run --json');
    expectExactRules(t, root, ['R3_SAMPLE_PATH']);
  }
  {
    const root = makeValidRoot(t);
    append(root, 'README.md', 'agent-lark-table --table examples/table-native-metrics.json --dry-run --json');
    expectExactRules(t, root, ['R3_SAMPLE_PATH']);
  }
  {
    const root = makeValidRoot(t);
    append(root, 'docs/QUICKSTART.md', 'agent-lark-send --request - --dry-run --json');
    append(root, 'docs/QUICKSTART.md', 'agent-lark-table --table - --dry-run --json');
    append(
      root,
      'docs/QUICKSTART.md',
      'agent-lark-send --request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json" --dry-run --json',
    );
    expectExactRules(t, root, []);
  }
});

test('R3: missing registry install in any of the four user docs yields R3_REGISTRY_INSTALL', (t) => {
  const docs = ['README.md', 'docs/QUICKSTART.md', 'docs/INTEGRATIONS.md', 'docs/AGENT-ONBOARDING.md'];
  for (const rel of docs) {
    const root = makeValidRoot(t);
    edit(root, rel, (source) =>
      source
        .split('\n')
        .filter((line) => !/npm\s+install\s+(?:-g\s+)?agent-lark-ui\b/.test(line))
        .filter((line) => !/npx\s+--yes\s+--package\s+agent-lark-ui\s+--(?:\s|$)/.test(line))
        .join('\n'),
    );
    expectRulesInclude(t, root, ['R3_REGISTRY_INSTALL']);
  }
});

test('R3: registry install pattern accepts npm install (with optional -g) and npx --yes --package agent-lark-ui --', (t) => {
  for (const badLine of ['npx --package agent-lark-ui agent-lark-send']) {
    const root = makeValidRoot(t);
    edit(root, 'README.md', (source) =>
      source
        .split('\n')
        .filter((line) => !/npm\s+install\s+(?:-g\s+)?agent-lark-ui\b/.test(line))
        .filter((line) => !/npx\s+--yes\s+--package\s+agent-lark-ui\s+--(?:\s|$)/.test(line))
        .concat([badLine])
        .join('\n'),
    );
    expectExactRules(t, root, ['R3_REGISTRY_INSTALL']);
  }
  {
    const root = makeValidRoot(t);
    expectExactRules(t, root, []);
  }
});

test('R3: missing current tag tarball URL in README or QUICKSTART yields R3_TARBALL_URL', (t) => {
  for (const rel of ['README.md', 'docs/QUICKSTART.md']) {
    const root = makeValidRoot(t);
    replaceAll(root, rel, TARBALL, 'https://example.invalid/no-tarball-here');
    expectExactRules(t, root, ['R3_TARBALL_URL']);
  }
});

test('R3: missing AGENT_ENV_FILE or --env-file in README or QUICKSTART yields R3_ENV_FLAG', (t) => {
  for (const rel of ['README.md', 'docs/QUICKSTART.md']) {
    for (const token of ['AGENT_ENV_FILE', '--env-file']) {
      const root = makeValidRoot(t);
      replaceAll(root, rel, token, 'ENV_FLAG_REMOVED');
      expectExactRules(t, root, ['R3_ENV_FLAG']);
    }
  }
});

// 11. R4 hygiene

const FORBIDDEN_MARKERS = [
  marker('oc_', '6b00'),
  marker('ou_', '7e71'),
  marker('free', 'cisco'),
  marker('OKR', ' Router'),
  marker('laun', 'chd'),
  marker('com', '.orca'),
];
const HOME_PREFIX = marker('/Us', 'ers/');

test('R4: each non-path forbidden marker in a doc yields exactly R4_FORBIDDEN without echoing the marker', (t) => {
  for (const forbidden of FORBIDDEN_MARKERS) {
    const root = makeValidRoot(t);
    append(root, 'README.md', `marker: ${forbidden}`);
    const { direct } = expectExactRules(t, root, ['R4_FORBIDDEN']);
    const finding = direct.findings.find((item) => item.rule === 'R4_FORBIDDEN');
    assert.equal(finding.message.includes(forbidden), false);
    assert.equal(finding.message.includes(forbidden.toLowerCase()), false);
  }
});

test('R4: forbidden marker inside a permission JSON still reports R4_FORBIDDEN', (t) => {
  for (const forbidden of FORBIDDEN_MARKERS) {
    const root = makeValidRoot(t);
    append(root, 'docs/permissions/feishu-minimal-send.json', forbidden);
    const { direct } = expectRulesInclude(t, root, ['R4_FORBIDDEN']);
    assert.equal(direct.findings.some((item) => item.rule === 'R4_HOME_PATH'), false);
    for (const finding of direct.findings.filter((item) => item.rule === 'R4_FORBIDDEN')) {
      assert.equal(finding.message.includes(forbidden), false);
    }
  }
});

test('R4: personal home-directory prefix yields exactly R4_HOME_PATH and never R4_FORBIDDEN', (t) => {
  for (const suffix of ['example/agent-lark-ui.env', marker('free', 'cisco') + '/agent-lark-ui.env']) {
    const root = makeValidRoot(t);
    append(root, 'README.md', `path: ${HOME_PREFIX}${suffix}`);
    const { direct } = expectExactRules(t, root, ['R4_HOME_PATH']);
    assert.equal(direct.findings.some((item) => item.rule === 'R4_FORBIDDEN'), false);
  }
});

test('R4: secret-like values yield R4_SECRET while documented placeholders pass', (t) => {
  const secrets = [
    `Bearer ${'a'.repeat(24)}`,
    `cli_${'a1b2c3d4'.repeat(4)}`,
    `oc_${'0123456789abcdef'.repeat(2)}`,
    `ou_${'fedcba9876543210'.repeat(2)}`,
    `om_${'0011223344556677'.repeat(2)}`,
    `FEISHU_APP_SECRET=${'s3cr3tValueAbcdefghijklmno'}`,
  ];
  for (const secret of secrets) {
    const root = makeValidRoot(t);
    append(root, 'docs/QUICKSTART.md', secret);
    expectExactRules(t, root, ['R4_SECRET']);
  }
  const root = makeValidRoot(t);
  const source = readRel(root, 'README.md');
  assert.ok(source.includes('cli_xxxxxxxxxxxxxxxx'));
  assert.ok(source.includes('your_app_secret_here'));
  assert.ok(source.includes('oc_example_chat_001'));
  assert.ok(source.includes('/absolute/path/to/agent-lark-ui.env'));
  expectExactRules(t, root, []);
});

// 12. R5 packaging

test('R5: packaging violations yield R5_PACKAGING', (t) => {
  {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    pkg.files = pkg.files.filter((entry) => entry !== '.env.example');
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    expectExactRules(t, root, ['R5_PACKAGING']);
  }
  for (const entry of ['specs', 'specs/features/x']) {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    pkg.files.push(entry);
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    expectExactRules(t, root, ['R5_PACKAGING']);
  }
  {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    pkg.version = 'next';
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    expectExactRules(t, root, ['R5_PACKAGING']);
  }
});

test('R5: unreadable or invalid package.json yields exactly R5_PACKAGING with dependent checks skipped', (t) => {
  {
    const root = makeValidRoot(t);
    writeFile(root, 'package.json', '{ not json');
    const { direct } = expectExactRules(t, root, ['R5_PACKAGING']);
    for (const skipped of ['R3_TARBALL_URL', 'R6_VERSION_DRIFT', 'R7_NPM_SCRIPT']) {
      assert.equal(direct.findings.some((item) => item.rule === skipped), false);
    }
  }
  {
    const root = makeValidRoot(t);
    fs.rmSync(path.join(root, 'package.json'));
    expectExactRules(t, root, ['R5_PACKAGING']);
  }
});

// 13. R6 version drift

test('R6: stale version token in any doc yields R6_VERSION_DRIFT; current v1.1.0 token passes', (t) => {
  for (const rel of [
    'README.md',
    'docs/QUICKSTART.md',
    'docs/INTEGRATIONS.md',
    'docs/AGENT-ONBOARDING.md',
  ]) {
    for (const stale of [STALE_TOKEN, STALE_TOKEN_2, 'v0.8.0']) {
      const root = makeValidRoot(t);
      append(root, rel, `Old release ${stale} is mentioned here.`);
      expectExactRules(t, root, ['R6_VERSION_DRIFT']);
    }
  }
  {
    const root = makeValidRoot(t);
    append(root, 'README.md', `Current v${VERSION} is the release.`);
    expectExactRules(t, root, []);
  }
});

test('R6/R3: version drift is version-agnostic against package.json#version', (t) => {
  const nextVersion = '1.0.1';
  {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    pkg.version = nextVersion;
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    const { direct } = expectRulesInclude(t, root, ['R3_TARBALL_URL', 'R6_VERSION_DRIFT']);
    assert.ok(direct.findings.some((item) => item.rule === 'R3_TARBALL_URL'));
    assert.ok(direct.findings.some((item) => item.rule === 'R6_VERSION_DRIFT'));
  }
  {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    pkg.version = nextVersion;
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    for (const rel of [
      'README.md',
      'docs/QUICKSTART.md',
      'docs/INTEGRATIONS.md',
      'docs/AGENT-ONBOARDING.md',
    ]) {
      replaceAll(root, rel, `v${VERSION}`, `v${nextVersion}`);
    }
    expectExactRules(t, root, []);
  }
});

// 13b. Published-era negatives (W4-T4)

test('R2_UNPUBLISHED_CLAIM: each of the four published-era forbidden phrases fails in any user doc', (t) => {
  const docs = ['README.md', 'docs/QUICKSTART.md', 'docs/INTEGRATIONS.md', 'docs/AGENT-ONBOARDING.md'];
  for (const phrase of PUBLISHED_FORBIDDEN) {
    for (const rel of docs) {
      const root = makeValidRoot(t);
      append(root, rel, `Status line: ${phrase} (should fail).`);
      const { direct } = expectExactRules(t, root, ['R2_UNPUBLISHED_CLAIM']);
      const finding = direct.findings.find((item) => item.rule === 'R2_UNPUBLISHED_CLAIM');
      assert.equal(finding.file, rel);
      assert.ok(finding.message.includes(rel + ':'));
    }
  }
});

test('R2_UNPUBLISHED_CLAIM: historical release notes are outside the four-doc scan scope', (t) => {
  const root = makeValidRoot(t);
  writeFile(
    root,
    'docs/releases/v.md',
    `# Historical notes\n\nThis release was ${PUBLISHED_FORBIDDEN[0]}.\n`,
  );
  expectExactRules(t, root, []);
});

test('R2_LIMITATIONS_MISSING: stale limitations heading fails with R6_VERSION_DRIFT', (t) => {
  {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', LIMITATIONS_HEADING, `## Current limitations (${STALE_TOKEN})`);
    expectExactRules(t, root, ['R2_LIMITATIONS_MISSING', 'R6_VERSION_DRIFT']);
  }
  {
    const root = makeValidRoot(t);
    replaceAll(root, 'docs/QUICKSTART.md', LIMITATIONS_HEADING, `## Current limitations (${STALE_TOKEN})`);
    expectExactRules(t, root, [
      'R2_LIMITATIONS_MISSING',
      'R2_TOKEN_MISSING',
      'R6_VERSION_DRIFT',
    ]);
  }
});

test('R2_LIMITATIONS_MISSING: each published-era limitation token is required in README and QUICKSTART', (t) => {
  for (const rel of ['README.md', 'docs/QUICKSTART.md']) {
    for (const token of LIMITATION_TOKENS) {
      const root = makeValidRoot(t);
      mutateLimitationsBody(root, rel, (body) => body.split(token).join('REMOVED_LIMIT_TOKEN'));
      expectRulesInclude(t, root, ['R2_LIMITATIONS_MISSING']);
    }
  }
});

test('R2_TOKEN_MISSING: missing AGENT-ONBOARDING npm install phrase fails while npx registry form remains', (t) => {
  const root = makeValidRoot(t);
  replaceAll(root, 'docs/AGENT-ONBOARDING.md', 'npm install -g agent-lark-ui', 'install the package');
  expectExactRules(t, root, ['R2_TOKEN_MISSING']);
});

// 14. R7 npm script

test('R7: missing or wrong check:docs-onboarding script yields R7_NPM_SCRIPT', (t) => {
  {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    delete pkg.scripts['check:docs-onboarding'];
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    expectExactRules(t, root, ['R7_NPM_SCRIPT']);
  }
  {
    const root = makeValidRoot(t);
    const pkg = JSON.parse(readRel(root, 'package.json'));
    pkg.scripts['check:docs-onboarding'] = 'node scripts/other.mjs';
    writeFile(root, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    expectExactRules(t, root, ['R7_NPM_SCRIPT']);
  }
});

// 15. CLI contract

test('CLI: --help exits 0 and prints usage', () => {
  const { result } = spawnGuard(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--root/);
  assert.match(result.stdout, /--json/);
  assert.match(result.stdout, /--help/);
});

test('CLI: unknown argument exits 2 with an error on stderr', () => {
  const { result } = spawnGuard(['--bogus']);
  assert.equal(result.status, 2);
  assert.notEqual(result.stderr.trim(), '');
});

test('CLI: missing --root value exits 2', () => {
  const { result } = spawnGuard(['--root']);
  assert.equal(result.status, 2);
  assert.notEqual(result.stderr.trim(), '');
});

test('CLI: --root is honored and --json output is deterministic and well-formed', (t) => {
  const root = makeValidRoot(t);
  replaceAll(root, 'README.md', 'Attention Fragmentation', 'REMOVED');
  const first = spawnGuard(['--root', root, '--json']);
  const second = spawnGuard(['--root', root, '--json']);
  assert.equal(first.result.status, 1);
  assert.equal(first.result.stdout, second.result.stdout);
  const payload = first.json;
  assert.equal(payload.ok, false);
  assert.equal(payload.root, root);
  assert.equal(typeof payload.summary.rules, 'number');
  assert.equal(typeof payload.summary.filesChecked, 'number');
  assert.equal(typeof payload.summary.findings, 'number');
  assert.equal(payload.summary.findings, payload.findings.length);
  for (const finding of payload.findings) {
    assert.deepEqual(Object.keys(finding).sort(), ['file', 'message', 'rule']);
  }
  const sortKey = (finding) => `${finding.rule}\u0000${finding.file}\u0000${finding.message}`;
  const sorted = [...payload.findings].sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  assert.deepEqual(payload.findings, sorted);
});

test('CLI: default root is resolved from the script location, not the working directory', () => {
  const { result, json } = spawnGuard(['--json'], { cwd: os.tmpdir() });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(json);
  assert.equal(json.ok, true);
  assert.deepEqual(json.findings, []);
  assert.equal(json.root, path.resolve(REPO_ROOT));
});

// 16. Static source hygiene and repository metadata

test('static hygiene: guard and test sources contain no literal forbidden markers or personal home prefix', () => {
  const patterns = [
    ...FORBIDDEN_MARKERS.map((value) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')),
    new RegExp(HOME_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  ];
  for (const sourcePath of [GUARD, GUARD_SOURCE]) {
    const source = fs.readFileSync(sourcePath, 'utf8');
    for (const pattern of patterns) {
      assert.equal(pattern.test(source), false, `${path.basename(sourcePath)} must not match ${pattern}`);
    }
  }
});

test('static hygiene: guard imports only Node builtins and shared lib helpers', () => {
  const source = fs.readFileSync(GUARD, 'utf8');
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  const allowed = new Set([
    'node:fs',
    'node:path',
    'node:url',
    'node:process',
    './lib/guard-cli.mjs',
    './lib/secret-patterns.mjs',
  ]);
  assert.ok(specifiers.length >= 4);
  for (const specifier of specifiers) {
    assert.ok(allowed.has(specifier), `unexpected import: ${specifier}`);
  }
  assert.equal(/\brequire\s*\(/.test(source), false);
  const helperSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/guard-cli.mjs'), 'utf8');
  const helperSpecs = [...helperSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(helperSpecs.length > 0);
  assert.ok(helperSpecs.every((specifier) => specifier.startsWith('node:')));
  assert.equal(/\brequire\s*\(/.test(helperSource), false);
  const patternsSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/secret-patterns.mjs'), 'utf8');
  const patternSpecs = [...patternsSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(patternSpecs, []);
  assert.equal(/\brequire\s*\(/.test(patternsSource), false);
});

test('repository metadata: package.json ships .env.example, has no specs entries, version 1.0.0, and wires the guard script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, VERSION);
  assert.ok(Array.isArray(pkg.files));
  assert.ok(pkg.files.includes('.env.example'));
  assert.equal(
    pkg.files.some(
      (entry) =>
        typeof entry === 'string' && (entry === 'specs' || entry.startsWith('specs/')),
    ),
    false,
  );
  assert.equal(
    pkg.scripts['check:docs-onboarding'],
    'node scripts/user-docs-onboarding-guard.mjs',
  );
  assert.deepEqual(pkg.dependencies, { '@larksuiteoapi/node-sdk': '^1.46.0' });
  assert.equal(pkg.bin['agent-lark-send'], './bin/agent-lark-send.mjs');
});

test('repository tree: the real repository passes the onboarding guard', () => {
  const { result, json } = spawnGuard(['--json'], { cwd: os.tmpdir() });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(json);
  assert.equal(json.ok, true);
  assert.equal(json.summary.findings, 0);
  assert.deepEqual(json.findings, []);
});

// 17. Review Round 1 closure tests (P1-1 and P2-1..P2-4)

test('R1: a required file symlinked outside root is missing and external content is never read', (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-onboarding-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const externalMalformed = path.join(outside, 'malformed.json');
  fs.writeFileSync(externalMalformed, '{ not json', 'utf8');
  const externalValid = path.join(outside, 'valid.json');
  fs.writeFileSync(externalValid, MINIMAL_JSON, 'utf8');

  for (const target of [externalMalformed, externalValid]) {
    const root = makeValidRoot(t);
    const link = path.join(root, 'docs/permissions/feishu-minimal-send.json');
    fs.rmSync(link);
    fs.symlinkSync(target, link);
    const { direct } = expectExactRules(t, root, ['R1_FILE_MISSING']);
    assert.equal(direct.findings.some((finding) => finding.rule === 'R1_JSON_INVALID'), false);
  }

  {
    const root = makeValidRoot(t);
    const outsidePkg = path.join(outside, 'package.json');
    fs.writeFileSync(
      outsidePkg,
      `${JSON.stringify(
        {
          name: 'outside-package',
          version: '9.9.9',
          files: ['.env.example', 'specs'],
          scripts: { 'check:docs-onboarding': 'node scripts/user-docs-onboarding-guard.mjs' },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    fs.rmSync(path.join(root, 'package.json'));
    fs.symlinkSync(outsidePkg, path.join(root, 'package.json'));
    expectExactRules(t, root, ['R5_PACKAGING']);
  }
});

test('R2 README preservation: AGENT_LARK_DEFAULT_TITLE row must be a real, unfenced pipe-delimited table row', (t) => {
  const originalRow = '| `AGENT_LARK_DEFAULT_TITLE` | Fallback reply title (default 通知). |';
  {
    const root = makeValidRoot(t);
    replaceAll(
      root,
      'README.md',
      originalRow,
      'not a table row | `AGENT_LARK_DEFAULT_TITLE` | 通知',
    );
    expectExactRules(t, root, ['R2_CONFIG_TABLE']);
  }
  {
    const root = makeValidRoot(t);
    replaceAll(root, 'README.md', originalRow, ['```text', originalRow, '```'].join('\n'));
    expectExactRules(t, root, ['R2_CONFIG_TABLE']);
  }
  {
    const root = makeValidRoot(t);
    replaceAll(
      root,
      'README.md',
      originalRow,
      '| `AGENT_LARK_DEFAULT_TITLE` | Fallback reply title (default none). |',
    );
    expectExactRules(t, root, ['R2_CONFIG_TABLE']);
  }
  {
    const root = makeValidRoot(t);
    append(root, 'README.md', 'not a table row | `AGENT_LARK_DEFAULT_TITLE` | 通知');
    expectExactRules(t, root, []);
  }
});

test('R4: a home-directory path and independent forbidden or secret markers on the same line all report', (t) => {
  {
    const root = makeValidRoot(t);
    append(
      root,
      'README.md',
      `path: ${HOME_PREFIX}example/agent-lark-ui.env marker: ${FORBIDDEN_MARKERS[0]}`,
    );
    expectExactRules(t, root, ['R4_FORBIDDEN', 'R4_HOME_PATH']);
  }
  {
    const root = makeValidRoot(t);
    append(
      root,
      'docs/QUICKSTART.md',
      `path: ${HOME_PREFIX}example/agent-lark-ui.env token: Bearer ${'b'.repeat(24)}`,
    );
    expectExactRules(t, root, ['R4_HOME_PATH', 'R4_SECRET']);
  }
});

test('R3: clone-relative ./examples sample paths in whitespace, =, and quoted forms yield R3_SAMPLE_PATH', (t) => {
  const snippets = [
    'agent-lark-send --request ./examples/single-choice-request.json --dry-run --json',
    'agent-lark-send --request=./examples/single-choice-request.json --dry-run --json',
    'agent-lark-send --request "./examples/single-choice-request.json" --dry-run --json',
    'agent-lark-table --table ./examples/table-native-metrics.json --dry-run --json',
    'agent-lark-table --table=./examples/table-native-metrics.json --dry-run --json',
    "agent-lark-table --table './examples/table-native-metrics.json' --dry-run --json",
  ];
  for (const snippet of snippets) {
    const root = makeValidRoot(t);
    append(root, 'docs/QUICKSTART.md', snippet);
    expectExactRules(t, root, ['R3_SAMPLE_PATH']);
  }
});

test('P1: the AGENT-ONBOARDING dry-run command includes a self-contained --request and exits 0 from an isolated cwd', (t) => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/AGENT-ONBOARDING.md'), 'utf8');
  assert.equal(
    /agent-lark-send --dry-run\b/.test(doc),
    false,
    'AGENT-ONBOARDING must not instruct a bare agent-lark-send --dry-run without --request',
  );
  assert.equal(/message id/i.test(doc), false, 'new sends report a request id, not a message id');
  assert.match(doc, /request id/i);
  assert.match(doc, /agent-lark-send --request - --dry-run --json <<'JSON'/);

  const matches = [
    ...doc.matchAll(
      /agent-lark-send --request - --dry-run --json <<'JSON'\r?\n\s*(\{[^\r\n]+\})\r?\n\s*JSON/g,
    ),
  ];
  assert.ok(
    matches.length >= 2,
    'AGENT-ONBOARDING must include runnable dry-run request heredocs in both prompts',
  );
  assert.match(
    doc,
    /AGENT_ENV_FILE=\/absolute\/path\/to\/agent-lark-ui\.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'/,
  );
  const requestJson = matches[0][1];
  const request = JSON.parse(requestJson);
  assert.equal(request.request_id, 'req_onboarding_demo_001');

  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-onboarding-dry-run-'));
  t.after(() => fs.rmSync(isolated, { recursive: true, force: true }));
  const replay = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'bin/agent-lark-send.mjs'), '--request', '-', '--dry-run', '--json'],
    { cwd: isolated, input: requestJson, encoding: 'utf8' },
  );
  assert.equal(replay.status, 0, replay.stderr || replay.stdout);
  const payload = JSON.parse(replay.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.dry_run, true);
  assert.equal(payload.request_id, 'req_onboarding_demo_001');
});

test('verified onboarding research boundary is documented without advertising an onboard command', (t) => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs/AGENT-ONBOARDING.md'), 'utf8');
  assert.match(doc, /## Verified onboarding research boundary/);
  for (const token of [
    'registerApp',
    'addons',
    'gray-scale',
    'cannot set sensitive',
    'cannot publish',
    'agent-lark-ui recall',
    'recalled',
    'im.message.recalled_v1',
    'manual steps',
  ]) {
    assert.ok(doc.includes(token), `AGENT-ONBOARDING missing research boundary token: ${token}`);
  }
  assert.equal(/agent-lark-ui\s+onboard\b/.test(doc), false);
  assert.equal(/--profile\s+(?:full|minimal)/.test(doc), false);
  const root = makeValidRoot(t);
  const result = runGuard({ root });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
});
