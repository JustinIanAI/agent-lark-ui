import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from './exec.mjs';

function tarballError(code, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  error.code = code;
  return error;
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * @param {{ repoRoot?: string, destDir?: string, env?: any, timeoutMs?: number }} [options]
 */
export async function packTarball({ repoRoot, destDir, env, timeoutMs = 120000 } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const result = await runCommand({
    command: 'npm',
    args: ['pack', '--json', '--pack-destination', destDir],
    cwd: repoRoot,
    env,
    timeoutMs,
  });
  if (result.code !== 0) {
    throw tarballError('GATE_PACK_FAILED', `npm pack failed: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw tarballError('GATE_PACK_FAILED', 'npm pack did not emit valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw tarballError('GATE_PACK_FAILED', 'npm pack must emit exactly one tarball');
  }
  const entry = parsed[0];
  const expectedFilename = `${entry.name}-${entry.version}.tgz`;
  if (entry.filename !== expectedFilename) {
    throw tarballError('GATE_PACK_FAILED', `unexpected tarball filename: ${entry.filename}`);
  }
  const tarballPath = path.join(destDir, entry.filename);
  if (!fs.existsSync(tarballPath)) {
    throw tarballError('GATE_PACK_FAILED', 'packed tarball path does not exist');
  }
  const sha256 = sha256File(tarballPath);
  return { ...entry, tarballPath, sha256 };
}

/**
 * @param {{ tarballPath?: string, projectDir?: string, env?: any, offline?: boolean, offlineDependenciesDir?: string | null, timeoutMs?: number }} [options]
 */
export async function installTarball({
  tarballPath,
  projectDir,
  env,
  offline = false,
  offlineDependenciesDir = null,
  timeoutMs = 180000,
} = {}) {
  fs.mkdirSync(projectDir, { recursive: true });
  const manifestPath = path.join(projectDir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    fs.writeFileSync(
      manifestPath,
      `${JSON.stringify({ name: 'release-gate-sandbox', version: '0.0.0', private: true }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  if (offline && offlineDependenciesDir && fs.existsSync(offlineDependenciesDir)) {
    const targetNodeModules = path.join(projectDir, 'node_modules');
    fs.cpSync(offlineDependenciesDir, targetNodeModules, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(offlineDependenciesDir, src);
        if (rel === '') return true;
        const first = rel.split(path.sep)[0];
        return first !== '.package-lock.json' && first !== '.bin' && first !== 'agent-lark-ui';
      },
    });
  }
  const args = ['install', '--prefix', projectDir, '--no-audit', '--no-fund', '--ignore-scripts'];
  if (offline) {
    args.push('--offline', '--prefer-offline');
  }
  args.push(tarballPath);
  return runCommand({
    command: 'npm',
    args,
    cwd: projectDir,
    env,
    timeoutMs,
  });
}

export function readInstalledPackage(packageDir) {
  const pkgPath = path.join(packageDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const bins = {};
  for (const [name, rel] of Object.entries(pkg.bin ?? {})) {
    const target = path.resolve(packageDir, rel);
    if (!fs.existsSync(target)) {
      throw tarballError('GATE_BIN_MISSING', `installed bin target missing: ${name}`);
    }
    bins[name] = target;
  }
  return { packageDir, pkg, bins };
}

export function listInstalledBins(projectDir) {
  const binDir = path.join(projectDir, 'node_modules', '.bin');
  const shims = fs.existsSync(binDir) ? fs.readdirSync(binDir).sort() : [];
  const pkgPath = path.join(projectDir, 'node_modules', 'agent-lark-ui', 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { bin: {} };
  const packageDir = path.join(projectDir, 'node_modules', 'agent-lark-ui');
  const targets = {};
  for (const [name, rel] of Object.entries(pkg.bin ?? {})) {
    targets[name] = path.resolve(packageDir, rel);
  }
  return { binDir, shims, targets, packageDir };
}
