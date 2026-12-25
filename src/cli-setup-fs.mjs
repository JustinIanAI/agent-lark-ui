/**
 * Atomic client configuration planner/writer and symlink-safe skill installer
 * for `agent-lark-ui setup`.
 *
 * Delegates TOML scanning to `src/internal/toml.mjs`, atomic file writes to
 * `src/internal/cas-fs.mjs`, and single-line sanitization to `src/cli-helpers.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { oneLine } from './cli-helpers.mjs';
import { writeFileAtomic } from './internal/cas-fs.mjs';
import { TomlScanError, scanToml } from './internal/toml.mjs';

const SERVER_KEY = 'agent-lark-ui';

export class SetupError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
  }
}

function buildCodexBlock(command, envFile) {
  return [
    '[mcp_servers.agent-lark-ui]',
    `command = ${JSON.stringify(command)}`,
    'args = []',
    `env = { AGENT_ENV_FILE = ${JSON.stringify(envFile)} }`,
  ].join('\n');
}

function normalizeBlock(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

function readConfigText(target) {
  try {
    return fs.readFileSync(target, 'utf8');
  } catch (error) {
    throw new SetupError('IO_ERROR', `cannot read ${target}: ${oneLine(error?.message ?? error)}`);
  }
}

export function planCodex({ target, exists, command, envFile, force }) {
  const block = buildCodexBlock(command, envFile);
  if (!exists) {
    return {
      status: 'configured',
      changed: true,
      content: `${block}\n`,
      existing: false,
    };
  }
  const original = readConfigText(target);
  let scan;
  try {
    scan = scanToml(original);
  } catch (error) {
    if (error instanceof TomlScanError) {
      throw new SetupError(error.code, error.message);
    }
    throw error;
  }
  if (scan.blocks.length > 1) {
    throw new SetupError('MCP_SERVER_EXISTS', 'Multiple [mcp_servers.agent-lark-ui] tables exist; refusing to modify.');
  }
  if (scan.blocks.length === 1) {
    const info = scan.blocks[0];
    const existingBlock = original.slice(info.startOffset, info.endOffset);
    if (normalizeBlock(existingBlock) === normalizeBlock(block)) {
      return {
        status: 'already_configured',
        changed: false,
        content: original,
        existing: true,
      };
    }
    if (!force) {
      throw new SetupError(
        'MCP_SERVER_EXISTS',
        `Existing [mcp_servers.agent-lark-ui] block differs in ${target}; use --force to replace it.`,
      );
    }
    const content = `${original.slice(0, info.startOffset)}${block}\n${original.slice(info.endOffset)}`;
    return { status: 'configured', changed: true, content, existing: true };
  }
  let prefix = original;
  if (prefix !== '') {
    if (!prefix.endsWith('\n')) prefix += '\n';
    prefix += '\n';
  }
  return {
    status: 'configured',
    changed: true,
    content: `${prefix}${block}\n`,
    existing: true,
  };
}

export function planJson({ target, exists, desiredEntry, force }) {
  if (!exists) {
    const obj = { mcpServers: { [SERVER_KEY]: desiredEntry } };
    return {
      status: 'configured',
      changed: true,
      content: `${JSON.stringify(obj, null, 2)}\n`,
      existing: false,
    };
  }
  const original = readConfigText(target);
  let parsed;
  try {
    parsed = JSON.parse(original);
  } catch {
    throw new SetupError('INVALID_CLIENT_CONFIG', `Invalid JSON in client config: ${target}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SetupError('INVALID_CLIENT_CONFIG', `Client config root must be a JSON object: ${target}`);
  }
  if (Object.hasOwn(parsed, 'mcpServers')) {
    const servers = parsed.mcpServers;
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
      throw new SetupError('INVALID_CLIENT_CONFIG', `Client config mcpServers must be a JSON object: ${target}`);
    }
  } else {
    parsed.mcpServers = {};
  }
  const servers = parsed.mcpServers;
  if (Object.hasOwn(servers, SERVER_KEY)) {
    if (isDeepStrictEqual(servers[SERVER_KEY], desiredEntry)) {
      return {
        status: 'already_configured',
        changed: false,
        content: original,
        existing: true,
      };
    }
    if (!force) {
      throw new SetupError(
        'MCP_SERVER_EXISTS',
        `Existing mcpServers.${SERVER_KEY} entry differs in ${target}; use --force to replace it.`,
      );
    }
    servers[SERVER_KEY] = desiredEntry;
  } else {
    servers[SERVER_KEY] = desiredEntry;
  }
  return {
    status: 'configured',
    changed: true,
    content: `${JSON.stringify(parsed, null, 2)}\n`,
    existing: true,
  };
}

function isWithin(parentReal, candidateReal) {
  return candidateReal === parentReal || candidateReal.startsWith(parentReal + path.sep);
}

export function planSkill({ packageRoot, skillDest }) {
  const sourceDir = path.resolve(packageRoot, 'skills', 'agent-lark-ui');
  let sourceStat;
  try {
    sourceStat = fs.lstatSync(sourceDir);
  } catch {
    throw new SetupError('IO_ERROR', `Skill source is missing: ${sourceDir}`);
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new SetupError('IO_ERROR', `Skill source is invalid: ${sourceDir}`);
  }
  const realSource = fs.realpathSync(sourceDir);

  const checkRegularFile = (abs, label) => {
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      throw new SetupError('IO_ERROR', `${label} is missing: ${abs}`);
    }
    if (stat.isSymbolicLink()) {
      throw new SetupError('IO_ERROR', `Skill source contains a symlink: ${abs}`);
    }
    if (!stat.isFile()) {
      throw new SetupError('IO_ERROR', `${label} is not a regular file: ${abs}`);
    }
    const real = fs.realpathSync(abs);
    if (!isWithin(realSource, real)) {
      throw new SetupError('IO_ERROR', `Skill source path escapes package source: ${abs}`);
    }
  };

  const skillMd = path.join(sourceDir, 'SKILL.md');
  checkRegularFile(skillMd, 'SKILL.md');

  const refsDir = path.join(sourceDir, 'references');
  let refsStat;
  try {
    refsStat = fs.lstatSync(refsDir);
  } catch {
    throw new SetupError('IO_ERROR', `Skill source references directory is missing: ${refsDir}`);
  }
  if (refsStat.isSymbolicLink() || !refsStat.isDirectory()) {
    throw new SetupError('IO_ERROR', `Skill source references directory is invalid: ${refsDir}`);
  }
  const realRefs = fs.realpathSync(refsDir);
  if (!isWithin(realSource, realRefs)) {
    throw new SetupError('IO_ERROR', 'Skill source references directory escapes package source');
  }

  const files = [{ rel: 'SKILL.md', abs: skillMd }];
  for (const name of fs.readdirSync(refsDir).sort()) {
    const abs = path.join(refsDir, name);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      throw new SetupError('IO_ERROR', `Cannot inspect skill source entry: ${abs}`);
    }
    if (stat.isSymbolicLink()) {
      throw new SetupError('IO_ERROR', `Skill source contains a symlink: ${abs}`);
    }
    if (!name.endsWith('.json')) continue;
    if (!stat.isFile()) {
      throw new SetupError('IO_ERROR', `Skill source entry is not a regular file: ${abs}`);
    }
    const real = fs.realpathSync(abs);
    if (!isWithin(realSource, real)) {
      throw new SetupError('IO_ERROR', `Skill source path escapes package source: ${abs}`);
    }
    files.push({ rel: `references/${name}`, abs });
  }

  const copies = files.map((file) => ({
    from: path.relative(packageRoot, file.abs).split(path.sep).join('/'),
    to: path.join(skillDest, ...file.rel.split('/')),
    rel: file.rel,
    abs: file.abs,
  }));
  return { copies };
}

function createBackup(target, originalBuffer) {
  const bak = `${target}.bak`;
  if (fs.existsSync(bak)) return null;
  let mode = 0o600;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    mode = 0o600;
  }
  try {
    fs.writeFileSync(bak, originalBuffer, { flag: 'wx', mode });
    fs.chmodSync(bak, mode);
    return bak;
  } catch (error) {
    if (error?.code === 'EEXIST') return null;
    throw new SetupError('IO_ERROR', `cannot create backup ${bak}: ${oneLine(error?.message ?? error)}`);
  }
}

export function applyConfigWrite({ target, plan, exists }) {
  let backupPath = null;
  let existingMode = 0o600;
  let originalBuffer = null;
  if (exists) {
    try {
      originalBuffer = fs.readFileSync(target);
      existingMode = fs.statSync(target).mode & 0o777;
    } catch (error) {
      throw new SetupError('IO_ERROR', `cannot inspect ${target}: ${oneLine(error?.message ?? error)}`);
    }
    backupPath = createBackup(target, originalBuffer);
  }
  try {
    writeFileAtomic(target, plan.content, { mode: exists ? existingMode : 0o600 });
  } catch (error) {
    throw new SetupError('IO_ERROR', `cannot write ${target}: ${oneLine(error?.message ?? error)}`);
  }
  return backupPath;
}

function lstatSkillPath(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new SetupError(
      'IO_ERROR',
      `cannot inspect skill destination ${targetPath}: ${oneLine(error?.message ?? error)}`,
    );
  }
}

function assertSkillDirectoryPath(dirPath) {
  const resolved = path.resolve(dirPath);
  let current = resolved;
  let stat = lstatSkillPath(current);
  if (stat === null) {
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
      stat = lstatSkillPath(current);
      if (stat !== null) break;
    }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SetupError('IO_ERROR', `skill destination is not a directory: ${current}`);
  }
}

export function validateSkillDestination(skillDest, skillPlan) {
  const dirs = [path.resolve(skillDest)];
  for (const copy of skillPlan.copies) {
    const dir = path.dirname(copy.to);
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  for (const dir of dirs) {
    assertSkillDirectoryPath(dir);
    const parent = path.dirname(dir);
    if (parent !== dir) {
      const parentStat = lstatSkillPath(parent);
      if (parentStat !== null && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
        throw new SetupError('IO_ERROR', `skill destination is not a directory: ${parent}`);
      }
    }
  }
}

function ensureDestinationDirectory(dirPath) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SetupError(
        'IO_ERROR',
        `cannot inspect skill destination ${dirPath}: ${oneLine(error?.message ?? error)}`,
      );
    }
    try {
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    } catch (mkdirError) {
      throw new SetupError(
        'IO_ERROR',
        `cannot create skill destination ${dirPath}: ${oneLine(mkdirError?.message ?? mkdirError)}`,
      );
    }
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SetupError('IO_ERROR', `skill destination is not a directory: ${dirPath}`);
  }
}

export function applySkillCopies(skillPlan, skillDest) {
  ensureDestinationDirectory(skillDest);
  for (const copy of skillPlan.copies) {
    const destDir = path.dirname(copy.to);
    ensureDestinationDirectory(destDir);
    let data;
    let mode = 0o644;
    try {
      data = fs.readFileSync(copy.abs);
      mode = fs.statSync(copy.abs).mode & 0o777;
    } catch (error) {
      throw new SetupError('IO_ERROR', `cannot read skill file ${copy.abs}: ${oneLine(error?.message ?? error)}`);
    }
    try {
      writeFileAtomic(copy.to, data, { mode });
    } catch (error) {
      throw new SetupError('IO_ERROR', `cannot write skill file ${copy.to}: ${oneLine(error?.message ?? error)}`);
    }
  }
}
