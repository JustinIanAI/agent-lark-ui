import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HOST_GUARD_PATH = path.join(LIB_DIR, 'host-guard.cjs');
export const NETWORK_BLOCK_PATH = path.join(LIB_DIR, 'network-block.cjs');

export const GATE_CONTROL_ENV_KEYS = Object.freeze(
  new Set(['GATE_PROTECTED_ROOTS', 'GATE_HOST_ACCESS_LOG', 'GATE_NETWORK_LOG', 'NODE_OPTIONS']),
);

const PARENT_ENV_ALLOWLIST = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SHELL', 'TERM', 'SystemRoot'];
const PATH_LIKE_KEYS = new Set([
  'HOME',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'AGENT_ENV_FILE',
  'AGENT_HITL_STORE',
  'FEISHU_HITL_STORE',
  'FEISHU_ENV_FILE',
  'FEISHU_BRIDGE_ENV_FILE',
  'AGENT_LARK_INBOUND_INBOX_DIR',
  'npm_config_cache',
  'npm_config_userconfig',
  'TMPDIR',
]);
const PATH_LIKE_SUFFIXES = ['_DIR', '_PATH', '_FILE', '_HOME'];

function sandboxError(code, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  error.code = code;
  return error;
}

export function isInsideOrEqual(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function createSandbox({ prefix = 'agent-lark-ui-gate-', keep = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const xdgConfigHome = path.join(home, '.config');
  const codexHome = path.join(root, 'codex-home');
  const npmCache = path.join(root, 'npm-cache');
  const project = path.join(root, 'project');
  const tmp = path.join(root, 'tmp');
  const logs = path.join(root, 'logs');
  const pack = path.join(root, 'pack');
  const userConfig = path.join(root, 'npmrc');
  for (const dir of [home, xdgConfigHome, codexHome, npmCache, project, tmp, logs, pack]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
  }
  const cleanupErrors = [];
  const cleanup = () => {
    if (keep) return { removed: false, errors: [] };
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(String(error?.message ?? error));
    }
    return { removed: !fs.existsSync(root), errors: [...cleanupErrors] };
  };
  return {
    root,
    home,
    xdgConfigHome,
    codexHome,
    npmCache,
    project,
    tmp,
    logs,
    pack,
    userConfig,
    cleanup,
    cleanupErrors,
  };
}

export function sandboxEnv(sandbox, extra = {}) {
  const env = {};
  for (const key of PARENT_ENV_ALLOWLIST) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  const projectTmp = path.join(sandbox.project, 'tmp');
  fs.mkdirSync(projectTmp, { recursive: true, mode: 0o700 });
  env.HOME = sandbox.home;
  env.XDG_CONFIG_HOME = sandbox.xdgConfigHome;
  env.CODEX_HOME = sandbox.codexHome;
  env.TMPDIR = sandbox.tmp;
  env.npm_config_cache = sandbox.npmCache;
  env.npm_config_userconfig = sandbox.userConfig;
  env.npm_config_update_notifier = 'false';
  env.npm_config_audit = 'false';
  env.npm_config_fund = 'false';

  const preloads = [];
  const protectedRoots = Array.isArray(extra.protectedRoots) ? extra.protectedRoots : null;
  const hostGuardPath = extra.hostGuardPath ?? HOST_GUARD_PATH;
  const networkBlockPath = extra.networkBlockPath ?? NETWORK_BLOCK_PATH;
  if (protectedRoots) {
    preloads.push(hostGuardPath);
    env.GATE_PROTECTED_ROOTS = JSON.stringify(protectedRoots);
    env.GATE_HOST_ACCESS_LOG = path.join(sandbox.logs, 'host-access.log');
  }
  if (extra.network) {
    preloads.push(networkBlockPath);
    env.GATE_NETWORK_LOG = path.join(sandbox.logs, 'network.log');
    env.HTTP_PROXY = 'http://127.0.0.1:9';
    env.HTTPS_PROXY = 'http://127.0.0.1:9';
    env.NO_PROXY = '';
  }
  if (preloads.length > 0) {
    env.NODE_OPTIONS = preloads.map((entry) => `--require ${entry}`).join(' ');
  }
  const extraEnv = extra.env && typeof extra.env === 'object' ? extra.env : {};
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined || value === null) continue;
    env[key] = String(value);
  }
  return env;
}

function normalizedRoots(values) {
  return [...new Set(values.map((value) => path.resolve(String(value))))].sort();
}

export function assertIsolatedEnv(env, { sandbox = undefined, protectedRoots = [], forbiddenValues = [] } = {}) {
  if (!sandbox || typeof sandbox.root !== 'string') {
    throw sandboxError('GATE_ENV_LEAK', 'sandbox is required for env isolation checks');
  }
  const root = path.resolve(sandbox.root);
  const roots = normalizedRoots(protectedRoots);
  const secrets = forbiddenValues.filter((v) => typeof v === 'string' && v.length > 0);

  if (env.GATE_HOST_ACCESS_LOG !== undefined) {
    const logPath = path.resolve(env.GATE_HOST_ACCESS_LOG);
    if (!isInsideOrEqual(logPath, root)) {
      throw sandboxError('GATE_ENV_LEAK', 'GATE_HOST_ACCESS_LOG must resolve inside the sandbox');
    }
  }
  if (env.GATE_NETWORK_LOG !== undefined) {
    const logPath = path.resolve(env.GATE_NETWORK_LOG);
    if (!isInsideOrEqual(logPath, root)) {
      throw sandboxError('GATE_ENV_LEAK', 'GATE_NETWORK_LOG must resolve inside the sandbox');
    }
  }
  if (env.GATE_PROTECTED_ROOTS !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(env.GATE_PROTECTED_ROOTS);
    } catch {
      throw sandboxError('GATE_ENV_LEAK', 'GATE_PROTECTED_ROOTS must be valid JSON');
    }
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string' || !path.isAbsolute(entry))) {
      throw sandboxError('GATE_ENV_LEAK', 'GATE_PROTECTED_ROOTS must be an array of absolute paths');
    }
    const actual = normalizedRoots(parsed);
    if (actual.length !== roots.length || actual.some((entry, index) => entry !== roots[index])) {
      throw sandboxError('GATE_ENV_LEAK', 'GATE_PROTECTED_ROOTS does not match the expected protected roots');
    }
  } else if (roots.length > 0) {
    throw sandboxError('GATE_ENV_LEAK', 'GATE_PROTECTED_ROOTS is required when protected roots are supplied');
  }
  const expectedPreloads = [];
  if (env.GATE_PROTECTED_ROOTS !== undefined) expectedPreloads.push(path.resolve(HOST_GUARD_PATH));
  if (env.GATE_NETWORK_LOG !== undefined) expectedPreloads.push(path.resolve(NETWORK_BLOCK_PATH));
  if (env.NODE_OPTIONS !== undefined) {
    const tokens = String(env.NODE_OPTIONS).trim().split(/\s+/).filter(Boolean);
    if (expectedPreloads.length === 0 || tokens.length !== expectedPreloads.length * 2) {
      throw sandboxError('GATE_ENV_LEAK', 'NODE_OPTIONS must contain exactly the expected gate preload entries');
    }
    for (let index = 0; index < tokens.length; index += 2) {
      const preload = tokens[index + 1];
      const expected = expectedPreloads[index / 2];
      if (tokens[index] !== '--require' || typeof preload !== 'string' || preload !== expected) {
        throw sandboxError('GATE_ENV_LEAK', 'NODE_OPTIONS contains an unsupported preload entry');
      }
    }
  } else if (expectedPreloads.length > 0) {
    throw sandboxError('GATE_ENV_LEAK', 'NODE_OPTIONS is missing expected gate preload entries');
  }

  for (const [key, rawValue] of Object.entries(env)) {
    if (GATE_CONTROL_ENV_KEYS.has(key)) continue;
    const value = String(rawValue ?? '');
    for (const rootPath of roots) {
      if (value.includes(rootPath)) {
        throw sandboxError('GATE_ENV_LEAK', `${key} contains a protected root path`);
      }
    }
    for (const secret of secrets) {
      if (value.includes(secret)) {
        throw sandboxError('GATE_ENV_LEAK', `${key} contains a forbidden value`);
      }
    }
    if (key === 'PATH') continue;
    const isPathKey = PATH_LIKE_KEYS.has(key) || PATH_LIKE_SUFFIXES.some((suffix) => key.endsWith(suffix));
    if (isPathKey && value !== '') {
      const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(sandbox.project, value);
      if (!isInsideOrEqual(resolved, root)) {
        throw sandboxError('GATE_ENV_LEAK', `${key} resolves outside the sandbox`);
      }
    }
  }
  return true;
}

export function readHostAccessLog(sandbox) {
  if (!sandbox || typeof sandbox.logs !== 'string') return [];
  const logPath = path.join(sandbox.logs, 'host-access.log');
  let text = '';
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      entries.push({ api: 'unknown', path: '<invalid>', ts: 0 });
    }
  }
  return entries;
}
