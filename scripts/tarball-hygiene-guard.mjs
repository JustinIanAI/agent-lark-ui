#!/usr/bin/env node
/**
 * Tarball hygiene guard for agent-lark-ui (C1).
 * Zero-dependency; imports only Node builtins.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { runGuardCli } from './lib/guard-cli.mjs';
import {
  FEISHU_ID_PATTERNS,
  SECRET_ASSIGNMENT_PATTERN,
  TARBALL_SECRET_PATTERNS,
  isPlaceholderSecretValue,
} from './lib/secret-patterns.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
  'MF_PACKAGE_INVALID',
  'MF_FIELD_INVALID',
  'MF_BIN_INVALID',
  'MF_FILES_INVALID',
  'MF_EXPORTS_INVALID',
  'MF_DEPENDENCIES_INVALID',
  'MF_SCRIPTS_INVALID',
  'PACK_COMMAND_FAILED',
  'PACK_MANIFEST_INVALID',
  'PACK_NAME_MISMATCH',
  'PACK_VERSION_MISMATCH',
  'PACK_FILENAME_MISMATCH',
  'PACK_FORBIDDEN_ENTRY',
  'PACK_REQUIRED_MISSING',
  'PACK_EVIDENCE_INCLUDED',
  'PACK_ENTRY_COUNT_MISMATCH',
  'PACK_ASSET_MISSING',
  'TARBALL_SIZE_EXCEEDED',
  'CONTENT_SECRET_FOUND',
  'CONTENT_ENV_EXAMPLE_INVALID',
  'CONTENT_PACKAGE_INVALID',
]);

const EXPECTED_BINS = [
  'agent-lark-bridge',
  'agent-lark-image',
  'agent-lark-mcp',
  'agent-lark-reply',
  'agent-lark-send',
  'agent-lark-table',
  'agent-lark-ui',
];
const REQUIRED_FILES = [
  'src',
  'bin',
  'docs',
  'examples',
  'skills',
  'CHANGELOG.md',
  'README.md',
  'LICENSE',
  '.env.example',
];
const RELEASE_NOTE_EXCLUSION_RE = /^!docs\/releases\/v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.md$/;
const EXPECTED_EXPORTS = {
  '.': './src/index.mjs',
  './adapters/orca-inbound': './src/adapters/orca-inbound.mjs',
};
const REQUIRED_SCRIPTS = {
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
  lint: 'biome check && npm run check:leaks && npm run check:docs-onboarding && npm run check:links',
  format: 'biome format --write',
  build: 'npm run check:version && npm run check:tarball',
  prepare: 'node scripts/install-git-hooks.mjs',
};
const REQUIRED_DEPENDENCY_NAME = '@larksuiteoapi/node-sdk';
const EXPECTED_DEV_DEPENDENCIES = {
  '@biomejs/biome': '2.6.12',
  '@types/node': '22.20.8',
  typescript: '5.9.3',
};
const EXPECTED_PUBLISH_CONFIG = { access: 'public', provenance: true };
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SEMVER_VERSION_PART = '\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?';
const SEMVER_COMPARATOR_RE = new RegExp(`^(?:[\\^~]|>=|<=|>|<|=)?${SEMVER_VERSION_PART}$`);
const SEMVER_HYPHEN_RE = new RegExp(`^${SEMVER_VERSION_PART}\\s+-\\s+${SEMVER_VERSION_PART}$`);

function isValidSemverRange(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const branches = trimmed.split(/\s*\|\|\s*/);
  return branches.every((branch) => {
    if (!branch) return false;
    if (SEMVER_HYPHEN_RE.test(branch)) return true;
    const tokens = branch.split(/\s+/);
    return tokens.length > 0 && tokens.every((token) => SEMVER_COMPARATOR_RE.test(token));
  });
}

function validateFilesManifest(files, version) {
  if (!Array.isArray(files)) return { ok: false, message: 'files must be an array' };
  if (files.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    return { ok: false, message: 'files entries must be non-empty strings' };
  }
  const seen = new Set(files);
  if (seen.size !== files.length) {
    return { ok: false, message: 'files must not contain duplicate entries' };
  }
  const missingRequired = REQUIRED_FILES.filter((entry) => !seen.has(entry));
  if (missingRequired.length > 0) {
    return { ok: false, message: `files missing required entries: ${missingRequired.join(', ')}` };
  }
  if (typeof version === 'string' && SEMVER_RE.test(version)) {
    const activeExclusion = `!docs/releases/v${version}.md`;
    if (!seen.has(activeExclusion)) {
      return { ok: false, message: `files must exclude active release notes ${activeExclusion}` };
    }
  }
  const requiredSet = new Set(REQUIRED_FILES);
  const unexpected = files.filter((entry) => !requiredSet.has(entry) && !RELEASE_NOTE_EXCLUSION_RE.test(entry));
  if (unexpected.length > 0) {
    return { ok: false, message: `files contains unexpected entries: ${unexpected.join(', ')}` };
  }
  return { ok: true };
}

function excludedReleaseNotesFor(pkg) {
  const excluded = new Set();
  if (Array.isArray(pkg?.files)) {
    for (const entry of pkg.files) {
      if (typeof entry === 'string' && RELEASE_NOTE_EXCLUSION_RE.test(entry)) {
        excluded.add(entry.slice(1));
      }
    }
  }
  if (typeof pkg?.version === 'string' && SEMVER_RE.test(pkg.version)) {
    excluded.add(`docs/releases/v${pkg.version}.md`);
  }
  return excluded;
}
const MAX_PACKED_BYTES = 786432;
const MAX_UNPACKED_BYTES = 3145728;
const HISTORICAL_RELEASE_NOTES = [
  'docs/releases/v0.6.0.md',
  'docs/releases/v0.6.1.md',
  'docs/releases/v0.7.0.md',
  'docs/releases/v0.7.1.md',
  'docs/releases/v0.8.0.md',
  'docs/releases/v0.9.0.md',
  'docs/releases/v0.9.1.md',
  'docs/releases/v0.9.2.md',
];
const REQUIRED_SKILL_REFS = [
  'blocks-schema.json',
  'contract-change.json',
  'execution-blocked.json',
  'info-request.json',
  'pr-review.json',
  'release-approval.json',
  'resource-coordination.json',
  'risk-authorization.json',
  'tech-decision.json',
];
const FIXED_REQUIRED_ENTRIES = [
  'package.json',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  '.env.example',
  'bin/agent-lark-bridge.mjs',
  'bin/agent-lark-image.mjs',
  'bin/agent-lark-mcp.mjs',
  'bin/agent-lark-reply.mjs',
  'bin/agent-lark-send.mjs',
  'bin/agent-lark-table.mjs',
  'bin/agent-lark-ui.mjs',
  'src/index.mjs',
  'skills/agent-lark-ui/SKILL.md',
  ...REQUIRED_SKILL_REFS.map((name) => `skills/agent-lark-ui/references/${name}`),
  'docs/QUICKSTART.md',
  'docs/INTEGRATIONS.md',
  'docs/AGENT-ONBOARDING.md',
  'docs/protocol.md',
  'docs/card-previews.md',
  'docs/permissions/feishu-minimal-send.json',
  'docs/permissions/feishu-full-bridge.json',
  ...HISTORICAL_RELEASE_NOTES,
];
const ALLOWED_EXACT = new Set(['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', '.env.example']);
const ALLOWED_PREFIXES = ['bin/', 'src/', 'docs/', 'examples/', 'skills/'];
const ENV_PLACEHOLDER_KEYS = [
  'LARK_APP_ID',
  'LARK_APP_SECRET',
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'AGENT_WEBHOOK_URL',
  'FEISHU_CHAT_ID',
  'LARK_CHAT_ID',
];
const PLACEHOLDER_RE = /^(?:|x+|your_[A-Za-z0-9_]*|.*example.*)$/i;

const TEXT_EXTENSIONS = new Set(['.md', '.json', '.mjs', '.example']);

function normalizePackPath(value) {
  return String(value).replace(/^\.\//, '');
}

function isAllowedPackPath(p) {
  if (ALLOWED_EXACT.has(p)) return true;
  return ALLOWED_PREFIXES.some((prefix) => p.startsWith(prefix));
}

function isForbiddenPackPath(p) {
  if (p === 'package-lock.json') return true;
  if (/^(?:test|specs|scripts|\.githooks|\.github|\.git|\.runtime|\.loopx|node_modules)\//.test(p)) return true;
  if (/(?:^|\/)\.env(?:\.|$)/.test(p) && p !== '.env.example') return true;
  if (/\.log$/.test(p) || /\.tgz$/.test(p)) return true;
  return false;
}

function listFilesRecursive(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.lstatSync(full);
    if (st.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else out.push(rel);
  }
  return out;
}

function pushFinding(findings, code, filePath, message) {
  findings.push({ code, path: filePath, message });
}

function isValidPublishConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === 2 &&
    keys[0] === 'access' &&
    keys[1] === 'provenance' &&
    value.access === EXPECTED_PUBLISH_CONFIG.access &&
    value.provenance === EXPECTED_PUBLISH_CONFIG.provenance
  );
}

function checkPackage(root, findings) {
  const pkgPath = path.join(root, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    pushFinding(findings, 'MF_PACKAGE_INVALID', 'package.json', 'package.json is missing or invalid JSON');
    return null;
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    pushFinding(findings, 'MF_PACKAGE_INVALID', 'package.json', 'package.json must be an object');
    return null;
  }
  const field = (ok, name, message) => {
    if (!ok) pushFinding(findings, 'MF_FIELD_INVALID', name, message);
  };
  field(pkg.name === 'agent-lark-ui', 'name', 'name must be agent-lark-ui');
  field(typeof pkg.version === 'string' && SEMVER_RE.test(pkg.version), 'version', 'version must be strict semver');
  field(
    typeof pkg.description === 'string' && pkg.description.trim().length > 0,
    'description',
    'description must be non-empty',
  );
  field(pkg.type === 'module', 'type', 'type must be module');
  field(pkg.license === 'MIT', 'license', 'license must be MIT');
  field(typeof pkg.author === 'string' && pkg.author.trim().length > 1, 'author', 'author must be non-empty');
  const repoUrl = pkg.repository?.url;
  const repoUrlPattern =
    /^(?:https:\/\/github\.com\/JustinIanAI\/agent-lark-ui(?:\.git)?|git\+https:\/\/github\.com\/JustinIanAI\/agent-lark-ui(?:\.git)?|git:\/\/github\.com\/JustinIanAI\/agent-lark-ui(?:\.git)?|git@github\.com:JustinIanAI\/agent-lark-ui(?:\.git)?)$/;
  field(
    typeof repoUrl === 'string' && repoUrlPattern.test(repoUrl),
    'repository.url',
    'repository.url must be the canonical agent-lark-ui repository URL',
  );
  field(pkg.homepage === 'https://github.com/JustinIanAI/agent-lark-ui#readme', 'homepage', 'homepage mismatch');
  field(pkg.bugs?.url === 'https://github.com/JustinIanAI/agent-lark-ui/issues', 'bugs.url', 'bugs.url mismatch');
  field(
    Array.isArray(pkg.keywords) &&
      pkg.keywords.length >= 10 &&
      pkg.keywords.every((entry) => typeof entry === 'string' && entry.trim() !== '') &&
      new Set(pkg.keywords).size === pkg.keywords.length,
    'keywords',
    'keywords must contain at least 10 unique non-empty strings',
  );
  field(pkg.engines?.node === '>=22.0.0', 'engines.node', 'engines.node must be >=22.0.0');
  field(!pkg.private || pkg.private === false, 'private', 'private must be absent or false');
  field(
    isValidPublishConfig(pkg.publishConfig),
    'publishConfig',
    'publishConfig must equal { "access": "public", "provenance": true }',
  );

  const bins = pkg.bin && typeof pkg.bin === 'object' ? Object.keys(pkg.bin).sort() : [];
  if (JSON.stringify(bins) !== JSON.stringify(EXPECTED_BINS)) {
    pushFinding(
      findings,
      'MF_BIN_INVALID',
      'bin',
      `bin keys must equal the 7 baseline bins: ${EXPECTED_BINS.join(', ')}`,
    );
  } else {
    for (const name of EXPECTED_BINS) {
      const rel = normalizePackPath(pkg.bin[name]);
      const full = path.resolve(root, rel);
      if (!fs.existsSync(full)) {
        pushFinding(findings, 'MF_BIN_INVALID', rel, `bin target missing: ${name}`);
        continue;
      }
      const st = fs.lstatSync(full);
      if ((st.mode & 0o777) !== 0o755) {
        pushFinding(findings, 'MF_BIN_INVALID', rel, `bin target mode must be 0755: ${name}`);
      }
      const firstLine = fs.readFileSync(full, 'utf8').split('\n')[0];
      if (firstLine !== '#!/usr/bin/env -S node --') {
        pushFinding(findings, 'MF_BIN_INVALID', rel, `bin shebang mismatch: ${name}`);
      }
    }
  }

  const filesCheck = validateFilesManifest(pkg.files, pkg.version);
  if (!filesCheck.ok) {
    pushFinding(findings, 'MF_FILES_INVALID', 'files', filesCheck.message);
  }
  if (JSON.stringify(pkg.exports) !== JSON.stringify(EXPECTED_EXPORTS)) {
    pushFinding(findings, 'MF_EXPORTS_INVALID', 'exports', 'exports must equal the 2 baseline entries');
  } else {
    for (const rel of Object.values(EXPECTED_EXPORTS)) {
      if (!fs.existsSync(path.resolve(root, rel))) {
        pushFinding(findings, 'MF_EXPORTS_INVALID', normalizePackPath(rel), 'exports target missing');
      }
    }
  }
  const deps =
    pkg.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
      ? pkg.dependencies
      : null;
  if (
    !deps ||
    !Object.hasOwn(deps, REQUIRED_DEPENDENCY_NAME) ||
    !isValidSemverRange(deps[REQUIRED_DEPENDENCY_NAME]) ||
    !Object.values(deps).every((range) => isValidSemverRange(range))
  ) {
    pushFinding(
      findings,
      'MF_DEPENDENCIES_INVALID',
      'dependencies',
      `dependencies must include ${REQUIRED_DEPENDENCY_NAME} with a valid semver range`,
    );
  }
  const devDeps =
    pkg.devDependencies && typeof pkg.devDependencies === 'object' && !Array.isArray(pkg.devDependencies)
      ? pkg.devDependencies
      : null;
  if (!devDeps || JSON.stringify(devDeps) !== JSON.stringify(EXPECTED_DEV_DEPENDENCIES)) {
    pushFinding(
      findings,
      'MF_DEPENDENCIES_INVALID',
      'devDependencies',
      'devDependencies must equal the allowlisted devDependencies set',
    );
  }
  for (const key of ['optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    const value = pkg[key];
    if (
      value !== undefined &&
      !(Array.isArray(value) && value.length === 0) &&
      !(value && typeof value === 'object' && Object.keys(value).length === 0)
    ) {
      pushFinding(findings, 'MF_DEPENDENCIES_INVALID', key, `${key} must be absent or empty`);
    }
  }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts) ? pkg.scripts : null;
  if (!scripts) {
    pushFinding(findings, 'MF_SCRIPTS_INVALID', 'scripts', 'scripts must be an object containing all required scripts');
  } else {
    const missingOrChanged = Object.entries(REQUIRED_SCRIPTS).filter(
      ([name, expectedCmd]) => scripts[name] !== expectedCmd,
    );
    const invalidValues = Object.entries(scripts).filter(([, cmd]) => typeof cmd !== 'string' || cmd.trim() === '');
    if (missingOrChanged.length > 0 || invalidValues.length > 0) {
      const reasons = [];
      if (missingOrChanged.length > 0) {
        reasons.push(`missing or modified required scripts: ${missingOrChanged.map(([name]) => name).join(', ')}`);
      }
      if (invalidValues.length > 0) {
        reasons.push(`empty or non-string scripts: ${invalidValues.map(([name]) => name).join(', ')}`);
      }
      pushFinding(findings, 'MF_SCRIPTS_INVALID', 'scripts', reasons.join('; '));
    }
  }
  return pkg;
}

function requiredEntriesFor(root) {
  const required = new Set(FIXED_REQUIRED_ENTRIES);
  for (const rel of listFilesRecursive(path.join(root, 'examples'), 'examples')) required.add(rel);
  if (fs.existsSync(path.join(root, 'docs', 'release-process.md'))) {
    required.add('docs/release-process.md');
  }
  return [...required].sort();
}

function checkPackManifest(root, pkg, packJson, findings) {
  let entry = packJson;
  if (Array.isArray(packJson)) {
    if (packJson.length !== 1) {
      pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', 'npm pack JSON must contain exactly one manifest');
      return;
    }
    entry = packJson[0];
  }
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.files)) {
    pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', 'pack manifest is missing files[]');
    return;
  }
  const version = pkg?.version ?? '0.0.0';
  if (entry.name !== 'agent-lark-ui') {
    pushFinding(findings, 'PACK_NAME_MISMATCH', 'pack', 'packed name must be agent-lark-ui');
  }
  if (entry.version !== pkg?.version) {
    pushFinding(findings, 'PACK_VERSION_MISMATCH', 'pack', `packed version must equal package.json version ${version}`);
  }
  if (entry.filename !== `agent-lark-ui-${version}.tgz`) {
    pushFinding(findings, 'PACK_FILENAME_MISMATCH', 'pack', `filename must be agent-lark-ui-${version}.tgz`);
  }
  const paths = entry.files.map((file) => normalizePackPath(file.path));
  const uniquePaths = [...new Set(paths)].sort();
  if (uniquePaths.length !== paths.length) {
    pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', 'pack manifest contains duplicate paths');
  }
  if (entry.entryCount !== entry.files.length || entry.files.length === 0) {
    pushFinding(
      findings,
      'PACK_ENTRY_COUNT_MISMATCH',
      'pack',
      `entryCount (${entry.entryCount}) must equal files.length (${entry.files.length}) and be non-zero`,
    );
  }
  const pathSet = new Set(paths);
  const excludedReleaseNotes = excludedReleaseNotesFor(pkg);
  for (const p of uniquePaths) {
    if (excludedReleaseNotes.has(p)) {
      pushFinding(findings, 'PACK_EVIDENCE_INCLUDED', p, `${p} must be excluded from the npm tarball`);
      continue;
    }
    if (isForbiddenPackPath(p) || !isAllowedPackPath(p)) {
      pushFinding(findings, 'PACK_FORBIDDEN_ENTRY', p, 'path is not allowed in the npm tarball');
    }
  }
  const required = requiredEntriesFor(root);
  for (const rel of required) {
    if (!pathSet.has(rel)) {
      pushFinding(findings, 'PACK_REQUIRED_MISSING', rel, `required entry missing from pack: ${rel}`);
    }
  }
  const validSize = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!validSize(entry.size)) {
    pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', 'packed size must be a finite non-negative number');
  } else if (entry.size > MAX_PACKED_BYTES) {
    pushFinding(findings, 'TARBALL_SIZE_EXCEEDED', 'pack', `packed size ${entry.size} exceeds ${MAX_PACKED_BYTES}`);
  }
  if (!validSize(entry.unpackedSize)) {
    pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', 'unpacked size must be a finite non-negative number');
  } else if (entry.unpackedSize > MAX_UNPACKED_BYTES) {
    pushFinding(
      findings,
      'TARBALL_SIZE_EXCEEDED',
      'pack',
      `unpacked size ${entry.unpackedSize} exceeds ${MAX_UNPACKED_BYTES}`,
    );
  }
  if (pkg?.bin) {
    for (const rel of Object.values(pkg.bin)) {
      const normalized = normalizePackPath(rel);
      if (!pathSet.has(normalized)) {
        pushFinding(findings, 'PACK_ASSET_MISSING', normalized, 'bin target is missing from the pack');
      }
    }
  }
  for (const rel of Object.values(EXPECTED_EXPORTS)) {
    const normalized = normalizePackPath(rel);
    if (!pathSet.has(normalized)) {
      pushFinding(findings, 'PACK_ASSET_MISSING', normalized, 'exports target is missing from the pack');
    }
  }
  for (const prefixEntry of REQUIRED_FILES) {
    const matched = paths.some((p) => p === prefixEntry || p.startsWith(`${prefixEntry}/`));
    if (!matched) {
      pushFinding(
        findings,
        'PACK_ASSET_MISSING',
        prefixEntry,
        `files prefix contributes no packed entry: ${prefixEntry}`,
      );
    }
  }
  const treeRefs = listFilesRecursive(
    path.join(root, 'skills', 'agent-lark-ui', 'references'),
    'skills/agent-lark-ui/references',
  )
    .map((rel) => rel.slice('skills/agent-lark-ui/references/'.length))
    .filter((name) => name.endsWith('.json'))
    .sort();
  const packedRefs = paths
    .filter((p) => p.startsWith('skills/agent-lark-ui/references/') && p.endsWith('.json'))
    .map((p) => p.slice('skills/agent-lark-ui/references/'.length))
    .sort();
  if (packedRefs.length !== REQUIRED_SKILL_REFS.length && packedRefs.length !== treeRefs.length) {
    pushFinding(findings, 'PACK_ASSET_MISSING', 'skills/agent-lark-ui/references', 'skill reference count mismatch');
  }
  if (treeRefs.length > 0 && JSON.stringify(packedRefs) !== JSON.stringify(treeRefs)) {
    pushFinding(
      findings,
      'PACK_ASSET_MISSING',
      'skills/agent-lark-ui/references',
      'packed skill references do not equal working-tree files',
    );
  }
  if (!pathSet.has('skills/agent-lark-ui/SKILL.md')) {
    pushFinding(findings, 'PACK_REQUIRED_MISSING', 'skills/agent-lark-ui/SKILL.md', 'SKILL.md missing from pack');
  }
}

function checkEnvExample(text, findings) {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, key, value] = match;
    if (ENV_PLACEHOLDER_KEYS.includes(key) && !PLACEHOLDER_RE.test(value)) {
      if (
        key.endsWith('_SECRET') ||
        key === 'AGENT_WEBHOOK_URL' ||
        key === 'FEISHU_CHAT_ID' ||
        key === 'LARK_CHAT_ID'
      ) {
        if (!/^x+$/i.test(value) && !/example/i.test(value) && !/^your_/.test(value)) {
          pushFinding(findings, 'CONTENT_ENV_EXAMPLE_INVALID', '.env.example', `${key} must be empty or a placeholder`);
        }
      }
    }
  }
  if (FEISHU_ID_PATTERNS.some((pattern) => pattern.re.test(text))) {
    pushFinding(
      findings,
      'CONTENT_SECRET_FOUND',
      '.env.example',
      '.env.example contains a real-looking credential or chat id',
    );
  }
}

function checkPackedContents(root, paths, pkg, findings) {
  const excludedReleaseNotes = excludedReleaseNotesFor(pkg);
  for (const raw of paths) {
    const p = normalizePackPath(raw);
    if (excludedReleaseNotes.has(p)) continue;
    const full = path.resolve(root, p);
    if (!full.startsWith(path.resolve(root) + path.sep)) continue;
    const ext = path.extname(p);
    const isEnvExample = p === '.env.example';
    if (!isEnvExample && !TEXT_EXTENSIONS.has(ext)) continue;
    let text;
    try {
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (isEnvExample) {
      checkEnvExample(text, findings);
    } else {
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        for (const pattern of TARBALL_SECRET_PATTERNS) {
          if (pattern.re.test(line)) {
            pushFinding(findings, 'CONTENT_SECRET_FOUND', p, `line ${index + 1} matches ${pattern.name}`);
          }
        }
        const secretAssign = SECRET_ASSIGNMENT_PATTERN.re.exec(line);
        if (secretAssign && !isPlaceholderSecretValue(secretAssign[1])) {
          pushFinding(findings, 'CONTENT_SECRET_FOUND', p, `line ${index + 1} contains a secret assignment`);
        }
      }
    }
    if (p === 'package.json') {
      try {
        const packedPkg = JSON.parse(text);
        if (packedPkg.version !== pkg?.version) {
          pushFinding(findings, 'CONTENT_PACKAGE_INVALID', p, 'packed package.json version mismatch');
        }
        if (
          JSON.stringify(packedPkg.files) !== JSON.stringify(pkg?.files) ||
          !validateFilesManifest(packedPkg.files, packedPkg.version).ok
        ) {
          pushFinding(findings, 'CONTENT_PACKAGE_INVALID', p, 'packed package.json files array mismatch');
        }
        if (JSON.stringify(packedPkg.bin) !== JSON.stringify(pkg?.bin)) {
          pushFinding(findings, 'CONTENT_PACKAGE_INVALID', p, 'packed package.json bin map mismatch');
        }
      } catch {
        pushFinding(findings, 'CONTENT_PACKAGE_INVALID', p, 'packed package.json is invalid JSON');
      }
    }
  }
}

function runPack(root) {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  if (result.error || result.status !== 0) {
    return { error: result.error?.message ?? result.stderr?.trim() ?? 'npm pack failed' };
  }
  try {
    return { packJson: JSON.parse(result.stdout) };
  } catch {
    return { error: 'npm pack emitted invalid JSON' };
  }
}

export function runGuard({ root = DEFAULT_ROOT, packJson = undefined, skipPack = false, packRunner = runPack } = {}) {
  const resolvedRoot = path.resolve(root);
  const findings = [];
  const pkg = checkPackage(resolvedRoot, findings);
  let pack = packJson;
  if (pack === undefined && !skipPack) {
    const result = packRunner(resolvedRoot);
    if (result.error) {
      pushFinding(findings, 'PACK_COMMAND_FAILED', 'pack', result.error);
    } else {
      pack = result.packJson;
      try {
        checkPackManifest(resolvedRoot, pkg, pack, findings);
      } catch (error) {
        pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', error?.message ?? String(error));
      }
      const entry = Array.isArray(pack) ? pack[0] : pack;
      if (entry && Array.isArray(entry.files)) {
        checkPackedContents(
          resolvedRoot,
          entry.files.map((file) => file.path),
          pkg,
          findings,
        );
      }
    }
  } else if (pack !== undefined) {
    try {
      checkPackManifest(resolvedRoot, pkg, pack, findings);
    } catch (error) {
      pushFinding(findings, 'PACK_MANIFEST_INVALID', 'pack', error?.message ?? String(error));
    }
    const entry = Array.isArray(pack) ? pack[0] : pack;
    if (entry && Array.isArray(entry.files)) {
      checkPackedContents(
        resolvedRoot,
        entry.files.map((file) => file.path),
        pkg,
        findings,
      );
    }
  }
  findings.sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.message !== b.message) return a.message < b.message ? -1 : 1;
    return 0;
  });
  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: {
      rules: RULES.length,
      filesChecked: Array.isArray(pack) ? (pack[0]?.files?.length ?? 0) : (pack?.files?.length ?? 0),
      findings: findings.length,
      packChecked: pack !== undefined,
    },
  };
}

const USAGE = `Usage: node scripts/tarball-hygiene-guard.mjs [--root <dir>] [--json] [--no-pack] [--help]

Options:
  --root <dir>   Repository root (default: repository root next to scripts/)
  --json         Print machine-readable JSON
  --no-pack      Skip npm pack --dry-run manifest checks
  --help         Show this help

Exit codes: 0 = OK, 1 = findings, 2 = usage error
`;

function formatHuman(result) {
  if (result.ok) return `tarball-hygiene-guard: OK (${result.summary.filesChecked} pack entries)\n`;
  const lines = result.findings.map((finding) => `${finding.code} ${finding.path}: ${finding.message}\n`);
  lines.push(`tarball-hygiene-guard: ${result.findings.length} finding(s)\n`);
  return lines.join('');
}

runGuardCli({
  name: 'tarball-hygiene-guard',
  scriptPath: SCRIPT_PATH,
  defaultRoot: DEFAULT_ROOT,
  usage: USAGE,
  booleanFlags: {
    '--no-pack': { key: 'skipPack', defaultValue: false, value: true },
  },
  run: (options) => runGuard({ root: options.root, skipPack: options.skipPack }),
  formatHuman,
});
