#!/usr/bin/env node
/**
 * Documentation onboarding guard for agent-lark-ui (rules R1-R7).
 *
 * Zero dependencies: imports only node:fs, node:path, node:url and node:process.
 * Never writes files and never reads outside the selected root directory.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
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
]);

const PACKAGE_FILE = 'package.json';
const README = 'README.md';
const QUICKSTART = 'docs/QUICKSTART.md';
const INTEGRATIONS = 'docs/INTEGRATIONS.md';
const ONBOARDING = 'docs/AGENT-ONBOARDING.md';
const MINIMAL_JSON = 'docs/permissions/feishu-minimal-send.json';
const FULL_JSON = 'docs/permissions/feishu-full-bridge.json';

const REQUIRED_FILES = Object.freeze([
  README,
  QUICKSTART,
  INTEGRATIONS,
  ONBOARDING,
  MINIMAL_JSON,
  FULL_JSON,
]);
const USER_DOCS = Object.freeze([README, QUICKSTART, INTEGRATIONS, ONBOARDING]);
const FILES_CHECKED = 1 + REQUIRED_FILES.length;
const EXPECTED_NPM_SCRIPT = 'node scripts/user-docs-onboarding-guard.mjs';
const TARBALL_BASE = 'https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v';
const TARBALL_SUFFIX = '.tar.gz';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SCOPE_RE = /^im:[a-z0-9_.:]+$/;
const LICENSE_TERMS = Object.freeze([
  'Attention Fragmentation',
  'Extraneous Cognitive Load',
  'Attentional Guidance',
  'Attentional Focus',
  'Human-Centered Information Presentation',
  '注意力碎片化',
  '外在认知负荷',
  '注意力引导',
  '注意力聚焦',
  '以人为中心的信息呈现',
]);
const README_TOKENS = Object.freeze([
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
  'NUL/C0/DEL',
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
]);
const README_TERMS = Object.freeze([...LICENSE_TERMS]);
const QUICKSTART_BASE_HEADINGS = Object.freeze([
  '## Prerequisites',
  '## Install, upgrade, and uninstall',
  '## Feishu app and permissions',
  '## Create the .env file',
  '## Offline verification (--dry-run)',
  '## Send your first live Card 2.0',
  '## Run the bridge',
]);
const QUICKSTART_TAIL_HEADINGS = Object.freeze(['## Troubleshooting']);

function limitationsHeadingFor(version) {
  return `## Current limitations (v${version})`;
}

function quickstartHeadingsFor(version) {
  return [
    ...QUICKSTART_BASE_HEADINGS,
    limitationsHeadingFor(version),
    ...QUICKSTART_TAIL_HEADINGS,
  ];
}

export function limitationTokensFor(version) {
  return [
    `v${version}`,
    'agent-lark-bridge',
    'AGENT_WEBHOOK_URL',
    'wait_for_decision',
    'FEISHU_CHAT_ID',
    '--chat-id',
    'FEISHU_DOMAIN',
    'open.feishu.cn',
  ];
}

export function onboardingPhrasesFor(version) {
  return [
    'never echo',
    'explicit confirmation',
    'npm install -g agent-lark-ui',
    `v${version}`,
    'FEISHU_DOMAIN',
  ];
}

export const PUBLISHED_ERA_FORBIDDEN = Object.freeze([
  'not yet published on the npm registry',
  'registry install is planned',
  'registry installation is planned',
  'not on npm yet',
]);
const MINIMAL_SCOPES = Object.freeze(['im:message:send_as_bot']);
const FULL_SCOPES = Object.freeze([
  'im:message.group_at_msg:readonly',
  'im:message.group_msg',
  'im:message.p2p_msg:readonly',
  'im:message.reactions:read',
  'im:message.reactions:write_only',
  'im:message:readonly',
  'im:message:send_as_bot',
  'im:resource',
]);
const QUICKSTART_TOKENS = Object.freeze([
  ...FULL_SCOPES,
  'permissions/feishu-minimal-send.json',
  'permissions/feishu-full-bridge.json',
  'chmod 600',
  '--dry-run',
  '--chat-id',
  'AGENT_WEBHOOK_URL',
  'ALLOWED_USER_IDS',
  'AGENT_LARK_INBOUND_INBOX_DIR',
]);
const INTEGRATIONS_STATIC_TOKENS = Object.freeze([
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
]);
const ONBOARDING_TOKENS = Object.freeze([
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
]);

const README_CONFIG_VAR = '`AGENT_LARK_DEFAULT_TITLE`';
const README_CONFIG_TEXT = '通知';
const README_FORBIDDEN_LITERAL = 'NUL/C0/C1';

// Forbidden markers are assembled from fragments so this script never contains
// a literal forbidden marker (mirrors scripts/check-leaks.mjs).
const NON_PATH_MARKERS = Object.freeze([
  new RegExp('oc_' + '6b00'),
  new RegExp('ou_' + '7e71'),
  new RegExp('free' + 'cisco', 'i'),
  new RegExp('OKR' + ' Router'),
  new RegExp('laun' + 'chd', 'i'),
  new RegExp('com' + '\\.orca', 'i'),
]);
const HOME_PATH_MARKER = new RegExp('/Us' + 'ers/');
const SECRET_PATTERNS = Object.freeze([
  /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}/i,
  /\bcli_(?!x+\b)[A-Za-z0-9]{16,}\b/,
  /\b(?:oc|ou|om)_[0-9a-fA-F]{16,}\b/,
]);
const SECRET_ASSIGN_PATTERN =
  /\b(?:LARK_APP_SECRET|FEISHU_APP_SECRET|APP_SECRET)\s*[=:]\s*["']?([A-Za-z0-9._-]{16,})/;
const NODE_BIN_PATTERN = /node\s+bin\//;
const CP_ENV_PATTERN = /\bcp\s+\.env\.example\s+\.env\b/;
const SAMPLE_PATH_PATTERN = /--(?:request|table)(?:=|\s+)["']?(?:\.\/)?examples\//;
const REGISTRY_INSTALL_PATTERN = /\bnpm\s+install\s+(?:-g\s+)?agent-lark-ui\b/;
const NPX_REGISTRY_INSTALL_PATTERN = /\bnpx\s+--yes\s+--package\s+agent-lark-ui\s+--(?:\s|$)/;
const VERSION_TOKEN_PATTERN = /\bv\d+\.\d+\.\d+\b/g;

const USAGE = `Usage: node scripts/user-docs-onboarding-guard.mjs [--root <dir>] [--json] [--help]

Checks the onboarding documentation contract for agent-lark-ui.

Options:
  --root <dir>   Directory to check (default: repository root next to scripts/)
  --json         Print machine-readable JSON instead of text
  --help         Show this help text

Exit codes: 0 = OK, 1 = findings, 2 = usage or internal error
`;

function toLines(text) {
  return text.split(/\r?\n/);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWithinRoot(realRoot, target) {
  const relative = path.relative(realRoot, target);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function readRootFile(root, rel) {
  const unreadable = { readable: false, text: '' };
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return unreadable;
  }
  let target;
  try {
    target = fs.realpathSync(path.join(realRoot, rel));
  } catch {
    return unreadable;
  }
  if (!isWithinRoot(realRoot, target)) return unreadable;
  try {
    if (!fs.statSync(target).isFile()) return unreadable;
    const text = fs.readFileSync(target, 'utf8');
    return { readable: true, text };
  } catch {
    return unreadable;
  }
}

function tarballUrlFor(version) {
  return `${TARBALL_BASE}${version}${TARBALL_SUFFIX}`;
}

function isLimitationsHeading(line, version) {
  if (typeof version !== 'string' || version === '') return false;
  return line === limitationsHeadingFor(version);
}

function extractLimitationsSection(content, version) {
  const lines = toLines(content);
  const start = lines.findIndex((line) => isLimitationsHeading(line, version));
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function quickstartHeadingIndex(content, heading, version) {
  return content.indexOf(heading);
}

function extractConfigSectionLines(content) {
  const lines = toLines(content);
  const start = lines.findIndex((line) => line.includes('## Configuration'));
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end);
}

function linesOutsideCodeFences(lines) {
  const result = [];
  let fence = null;
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence[0] &&
        fenceMatch[1].length >= fence.length &&
        line.trim() === fenceMatch[1].trim()
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    result.push(line);
  }
  return result;
}

function parseConfigTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const cells = trimmed
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim());
  if (cells.length < 2) return null;
  if (cells[0] !== README_CONFIG_VAR) return null;
  return cells;
}

function isPlaceholderSecret(value) {
  if (/^x+$/i.test(value)) return true;
  if (/^your_/i.test(value)) return true;
  if (/example/i.test(value)) return true;
  if (value === 'your_app_secret_here') return true;
  return false;
}

function normalizeFindings(findings) {
  const seen = new Map();
  for (const finding of findings) {
    const key = `${finding.rule}\u0000${finding.file}\u0000${finding.message}`;
    if (!seen.has(key)) {
      seen.set(key, {
        rule: finding.rule,
        file: finding.file,
        message: finding.message,
      });
    }
  }
  return [...seen.values()].sort((left, right) => {
    if (left.rule !== right.rule) return left.rule < right.rule ? -1 : 1;
    if (left.file !== right.file) return left.file < right.file ? -1 : 1;
    if (left.message !== right.message) return left.message < right.message ? -1 : 1;
    return 0;
  });
}

export function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const findings = [];
  const add = (rule, file, message) => {
    findings.push({ rule, file, message });
  };

  const docs = new Map();
  const permissionTexts = new Map();

  // R1: required files must exist and be non-empty.
  for (const rel of REQUIRED_FILES) {
    const file = readRootFile(resolvedRoot, rel);
    if (!file.readable || file.text.trim() === '') {
      add('R1_FILE_MISSING', rel, `required file is missing: ${rel}`);
      continue;
    }
    docs.set(rel, file.text);
    if (rel === MINIMAL_JSON || rel === FULL_JSON) {
      permissionTexts.set(rel, file.text);
    }
  }

  // R1: permission JSON schema and locked scope sets.
  const permissionSpecs = [
    { rel: MINIMAL_JSON, scopes: MINIMAL_SCOPES, label: 'minimal' },
    { rel: FULL_JSON, scopes: FULL_SCOPES, label: 'full-bridge' },
  ];
  for (const spec of permissionSpecs) {
    const text = permissionTexts.get(spec.rel);
    if (text === undefined) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      add('R1_JSON_INVALID', spec.rel, `invalid JSON: ${spec.rel}`);
      continue;
    }
    const schemaProblems = validatePermissionSchema(parsed);
    if (schemaProblems.length > 0) {
      for (const problem of schemaProblems) {
        add('R1_SCHEMA', spec.rel, `permission template schema violation: ${problem}`);
      }
      continue;
    }
    if (!arrayEquals(parsed.scopes.tenant, spec.scopes)) {
      add(
        'R1_SCOPE_SET',
        spec.rel,
        `${path.basename(spec.rel)} tenant scopes must equal the locked ${spec.label} set`,
      );
    }
  }

  // Package metadata parsing (used by R2 version-derived tokens, R3, R5, R6, R7).
  const pkgFile = readRootFile(resolvedRoot, PACKAGE_FILE);
  let pkg = null;
  let pkgInvalid = false;
  if (!pkgFile.readable) {
    pkgInvalid = true;
  } else {
    try {
      const parsed = JSON.parse(pkgFile.text);
      if (isPlainObject(parsed)) pkg = parsed;
      else pkgInvalid = true;
    } catch {
      pkgInvalid = true;
    }
  }
  let version = null;
  let versionValid = false;
  if (!pkgInvalid && typeof pkg.version === 'string' && SEMVER_RE.test(pkg.version)) {
    version = pkg.version;
    versionValid = true;
  }

  // R2/R3/R4/R6: user Markdown documents.
  const readme = docs.get(README);
  if (readme !== undefined) {
    for (const term of README_TERMS) {
      if (!readme.includes(term)) {
        add('R2_TERM_MISSING', README, `README.md is missing terminology term: ${term}`);
      }
    }
    for (const token of README_TOKENS) {
      if (!readme.includes(token)) {
        add('R2_TOKEN_MISSING', README, `${README} is missing required token: ${token}`);
      }
    }
    const configLines = extractConfigSectionLines(readme);
    if (configLines === null) {
      add(
        'R2_CONFIG_TABLE',
        README,
        'README.md configuration section is missing required row/text: ## Configuration heading',
      );
    } else {
      const configRows = linesOutsideCodeFences(configLines)
        .map(parseConfigTableRow)
        .filter((cells) => cells !== null);
      if (configRows.length === 0) {
        add(
          'R2_CONFIG_TABLE',
          README,
          'README.md configuration section is missing required row/text: AGENT_LARK_DEFAULT_TITLE table row',
        );
      } else if (!configRows.some((cells) => cells[1].includes(README_CONFIG_TEXT))) {
        add(
          'R2_CONFIG_TABLE',
          README,
          'README.md configuration section is missing required row/text: 通知',
        );
      }
    }
    if (readme.includes(README_FORBIDDEN_LITERAL)) {
      add(
        'R2_FORBIDDEN_TOKEN',
        README,
        'README.md must not contain the literal NUL/C0/C1',
      );
    }
  }

  const quickstart = docs.get(QUICKSTART);
  if (quickstart !== undefined) {
    const staticHeadings = [...QUICKSTART_BASE_HEADINGS, ...QUICKSTART_TAIL_HEADINGS];
    const orderedHeadings = versionValid
      ? [...QUICKSTART_BASE_HEADINGS, limitationsHeadingFor(version), ...QUICKSTART_TAIL_HEADINGS]
      : staticHeadings;
    for (const heading of orderedHeadings) {
      if (!quickstart.includes(heading)) {
        add('R2_TOKEN_MISSING', QUICKSTART, `${QUICKSTART} is missing required token: ${heading}`);
      }
    }
    const headingIndices = orderedHeadings.map((heading) => quickstartHeadingIndex(quickstart, heading, version));
    if (headingIndices.every((index) => index >= 0)) {
      let ordered = true;
      for (let index = 1; index < headingIndices.length; index += 1) {
        if (headingIndices[index] <= headingIndices[index - 1]) {
          ordered = false;
          break;
        }
      }
      if (!ordered) {
        add(
          'R2_HEADING_ORDER',
          QUICKSTART,
          `${QUICKSTART} locked headings are out of order: the nine locked headings must appear in the locked order`,
        );
      }
    }
    for (const token of QUICKSTART_TOKENS) {
      if (!quickstart.includes(token)) {
        add('R2_TOKEN_MISSING', QUICKSTART, `${QUICKSTART} is missing required token: ${token}`);
      }
    }
  }

  const integrations = docs.get(INTEGRATIONS);
  if (integrations !== undefined) {
    for (const token of INTEGRATIONS_STATIC_TOKENS) {
      if (!integrations.includes(token)) {
        add('R2_TOKEN_MISSING', INTEGRATIONS, `${INTEGRATIONS} is missing required token: ${token}`);
      }
    }
  }

  const onboarding = docs.get(ONBOARDING);
  if (onboarding !== undefined) {
    for (const token of ONBOARDING_TOKENS) {
      if (!onboarding.includes(token)) {
        add('R2_TOKEN_MISSING', ONBOARDING, `${ONBOARDING} is missing required token: ${token}`);
      }
    }
    const lowerOnboarding = onboarding.toLowerCase();
    const phrases = versionValid
      ? onboardingPhrasesFor(version)
      : onboardingPhrasesFor('').filter((phrase) => !phrase.startsWith('v'));
    for (const phrase of phrases) {
      if (!lowerOnboarding.includes(phrase.toLowerCase())) {
        add('R2_TOKEN_MISSING', ONBOARDING, `${ONBOARDING} is missing required token: ${phrase}`);
      }
    }
  }

  // R2: honest limitations sections in README and QUICKSTART.
  if (versionValid) {
    const heading = limitationsHeadingFor(version);
    for (const rel of [README, QUICKSTART]) {
      const content = docs.get(rel);
      if (content === undefined) continue;
      const section = extractLimitationsSection(content, version);
      if (section === null) {
        add('R2_LIMITATIONS_MISSING', rel, `${rel} limitations section is missing: ${heading}`);
      } else {
        for (const token of limitationTokensFor(version)) {
          if (!section.includes(token)) {
            add('R2_LIMITATIONS_MISSING', rel, `${rel} limitations section is missing: ${token}`);
          }
        }
      }
    }
  }

  // R5: packaging hygiene.
  if (pkgInvalid) {
    add('R5_PACKAGING', PACKAGE_FILE, 'package.json is unreadable or invalid JSON');
  } else {
    if (!versionValid) {
      add('R5_PACKAGING', PACKAGE_FILE, 'package.json version is not valid semver');
    }
    const files = Array.isArray(pkg.files) ? pkg.files.filter((entry) => typeof entry === 'string') : [];
    if (!files.includes('.env.example')) {
      add('R5_PACKAGING', PACKAGE_FILE, 'package.json files must include .env.example');
    }
    if (files.some((entry) => entry === 'specs' || entry.startsWith('specs/'))) {
      add('R5_PACKAGING', PACKAGE_FILE, 'package.json files must not include specs/');
    }
  }

  // R2: version-derived tag tarball URL for INTEGRATIONS and AGENT-ONBOARDING.
  if (versionValid) {
    const url = tarballUrlFor(version);
    if (integrations !== undefined && !integrations.includes(url)) {
      add('R2_TOKEN_MISSING', INTEGRATIONS, `${INTEGRATIONS} is missing required token: ${url}`);
    }
    if (onboarding !== undefined && !onboarding.includes(url)) {
      add('R2_TOKEN_MISSING', ONBOARDING, `${ONBOARDING} is missing required token: ${url}`);
    }
  }

  // R4 hygiene: six non-path forbidden markers, home-directory prefix, secrets.
  for (const rel of [...USER_DOCS, MINIMAL_JSON, FULL_JSON]) {
    let content;
    if (rel === MINIMAL_JSON || rel === FULL_JSON) {
      content = permissionTexts.get(rel);
    } else {
      content = docs.get(rel);
    }
    if (content === undefined) continue;
    scanHygiene(content, rel, add);
  }

  // R3/R6: broken commands, env flags, tarball URL, version drift.
  for (const rel of USER_DOCS) {
    const content = docs.get(rel);
    if (content === undefined) continue;
    const lines = toLines(content);
    let hasRegistryInstall = false;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      if (NODE_BIN_PATTERN.test(line)) {
        add('R3_NODE_BIN', rel, `${rel} contains a repository-relative 'node bin/' command`);
      }
      if (CP_ENV_PATTERN.test(line)) {
        add(
          'R3_CP_ENV',
          rel,
          `${rel} contains the broken bare '.env.example -> .env' copy command`,
        );
      }
      if (SAMPLE_PATH_PATTERN.test(line)) {
        add(
          'R3_SAMPLE_PATH',
          rel,
          `${rel} contains a clone-relative examples/ path in a normative command`,
        );
      }
      if (REGISTRY_INSTALL_PATTERN.test(line) || NPX_REGISTRY_INSTALL_PATTERN.test(line)) {
        hasRegistryInstall = true;
      }
      const lowerLine = line.toLowerCase();
      for (const phrase of PUBLISHED_ERA_FORBIDDEN) {
        if (lowerLine.includes(phrase.toLowerCase())) {
          add(
            'R2_UNPUBLISHED_CLAIM',
            rel,
            `${rel}:${lineIndex + 1} contains unpublished-era claim: ${phrase}`,
          );
        }
      }
    }
    if (!hasRegistryInstall) {
      add(
        'R3_REGISTRY_INSTALL',
        rel,
        `${rel} is missing a registry install command (npm install -g agent-lark-ui or npx --yes --package agent-lark-ui --)`,
      );
    }
    if (rel === README || rel === QUICKSTART) {
      for (const token of ['AGENT_ENV_FILE', '--env-file']) {
        if (!content.includes(token)) {
          add('R3_ENV_FLAG', rel, `${rel} is missing required env-file token: ${token}`);
        }
      }
      if (versionValid) {
        const url = tarballUrlFor(version);
        if (!content.includes(url)) {
          add('R3_TARBALL_URL', rel, `${rel} is missing the current tag tarball URL`);
        }
      }
    }
    if (versionValid) {
      const allowed = new Set([`v${version}`]);
      for (const match of content.matchAll(VERSION_TOKEN_PATTERN)) {
        const token = match[0];
        if (!allowed.has(token)) {
          add('R6_VERSION_DRIFT', rel, `${rel} references stale version token: ${token}`);
        }
      }
    }
  }

  // R7: npm script wiring.
  if (!pkgInvalid) {
    const scripts = isPlainObject(pkg.scripts) ? pkg.scripts : {};
    if (scripts['check:docs-onboarding'] !== EXPECTED_NPM_SCRIPT) {
      add(
        'R7_NPM_SCRIPT',
        PACKAGE_FILE,
        `package.json scripts["check:docs-onboarding"] must equal "${EXPECTED_NPM_SCRIPT}"`,
      );
    }
  }

  const normalized = normalizeFindings(findings);
  return {
    ok: normalized.length === 0,
    root: resolvedRoot,
    findings: normalized,
    summary: {
      rules: RULES.length,
      filesChecked: FILES_CHECKED,
      findings: normalized.length,
    },
  };
}

function validatePermissionSchema(value) {
  const problems = [];
  if (!isPlainObject(value)) {
    return ['root must be a JSON object'];
  }
  const rootKeys = Object.keys(value);
  if (rootKeys.length !== 1 || rootKeys[0] !== 'scopes') {
    problems.push('root must contain only the "scopes" key');
  }
  const scopes = value.scopes;
  if (!isPlainObject(scopes)) {
    problems.push('"scopes" must be a JSON object');
    return problems;
  }
  const scopeKeys = Object.keys(scopes).sort();
  if (scopeKeys.length !== 2 || scopeKeys[0] !== 'tenant' || scopeKeys[1] !== 'user') {
    problems.push('"scopes" must contain exactly the "tenant" and "user" keys');
  }
  if (!Array.isArray(scopes.tenant)) {
    problems.push('"tenant" must be an array');
  } else {
    if (scopes.tenant.length === 0) {
      problems.push('"tenant" must be a non-empty array');
    }
    const seen = new Set();
    for (const entry of scopes.tenant) {
      if (typeof entry !== 'string') {
        problems.push('"tenant" entries must be strings');
        break;
      }
      if (!SCOPE_RE.test(entry)) {
        problems.push('"tenant" entries must match the scope pattern im:<lowercase>');
        break;
      }
      if (seen.has(entry)) {
        problems.push('"tenant" entries must be unique');
        break;
      }
      seen.add(entry);
    }
  }
  if (!Array.isArray(scopes.user)) {
    problems.push('"user" must be an array');
  } else if (scopes.user.length > 0) {
    problems.push('"user" must be empty');
  }
  return problems;
}

function arrayEquals(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function collectMatchSpans(text, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  const spans = [];
  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length });
  }
  return spans;
}

function homePathSpans(line) {
  const spans = [];
  for (const match of collectMatchSpans(line, HOME_PATH_MARKER)) {
    let end = match.end;
    while (end < line.length && /[A-Za-z0-9._~/@+-]/.test(line[end])) end += 1;
    spans.push({ start: match.start, end });
  }
  return spans;
}

function overlapsAnySpan(span, spans) {
  return spans.some((other) => span.start < other.end && span.end > other.start);
}

function scanHygiene(content, rel, add) {
  const lines = toLines(content);
  for (const line of lines) {
    const homeSpans = homePathSpans(line);
    if (homeSpans.length > 0) {
      add('R4_HOME_PATH', rel, `${rel} contains an absolute personal home-directory path`);
    }
    let forbidden = false;
    for (const pattern of NON_PATH_MARKERS) {
      for (const match of collectMatchSpans(line, pattern)) {
        if (!overlapsAnySpan(match, homeSpans)) {
          forbidden = true;
          break;
        }
      }
      if (forbidden) break;
    }
    if (forbidden) {
      add('R4_FORBIDDEN', rel, `${rel} contains a forbidden repository marker`);
    }
    let secret = SECRET_PATTERNS.some((pattern) => pattern.test(line));
    if (!secret) {
      const assignment = SECRET_ASSIGN_PATTERN.exec(line);
      if (assignment && !isPlaceholderSecret(assignment[1])) {
        secret = true;
      }
    }
    if (secret) {
      add('R4_SECRET', rel, `${rel} contains a secret-like value`);
    }
  }
}

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { root: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--root') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new UsageError('--root requires a directory argument');
      }
      options.root = next;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value === '') {
        throw new UsageError('--root requires a directory argument');
      }
      options.root = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function formatHuman(result) {
  if (result.ok) return 'docs-onboarding-guard: OK\n';
  const lines = result.findings.map(
    (finding) => `${finding.rule} ${finding.file}: ${finding.message}\n`,
  );
  lines.push(`docs-onboarding-guard: ${result.findings.length} finding(s)\n`);
  return lines.join('');
}

function isEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(SCRIPT_PATH);
  } catch {
    return path.resolve(entry) === SCRIPT_PATH;
  }
}

if (isEntrypoint()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(USAGE);
      process.exitCode = 0;
    } else {
      const result = runGuard({ root: options.root ?? DEFAULT_ROOT });
      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(formatHuman(result));
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`docs-onboarding-guard: ${message}\n`);
    process.exitCode = 2;
  }
}
