import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, HOST_GUARD_PATH } from '../lib/sandbox.mjs';
import { takeSnapshot, diffSnapshots } from '../lib/host-snapshot.mjs';

const FIXED_TIME = new Date('2026-12-21T00:00:00.000Z');

export function evaluateHostPollution({
  before = null,
  after = null,
  blockedAccesses = 0,
  sandboxLeaks = [],
  worktreeDirty = false,
  envLeak = null,
  snapshotError = null,
  quiescentPrerequisiteMet = true,
} = {}) {
  const checks = [];
  const failures = [];
  const addCheck = (name, ok, detail = '', code = 'C10_HOST_MUTATED') => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: 'c10', message: detail });
  };
  let mutated = [];
  if (snapshotError) {
    addCheck('host_snapshot', false, redact(snapshotError), 'C10_SNAPSHOT_INCOMPLETE');
  } else if (before && after) {
    try {
      const diff = diffSnapshots(before, after);
      mutated = diff.mutated;
      const gateMutations = diff.byClass.gate;
      const envMutations = diff.byClass.environment;
      addCheck(
        'gate_roots_unchanged',
        gateMutations.length === 0,
        gateMutations.length === 0
          ? 'gate-owned roots unchanged'
          : `gate roots mutated: ${[...new Set(gateMutations.map((m) => m.root))].join(', ')}`,
        'C10_HOST_MUTATED',
      );
      addCheck(
        'environment_roots_unchanged',
        envMutations.length === 0,
        envMutations.length === 0
          ? 'broad host roots unchanged'
          : `environment roots mutated: ${[...new Set(envMutations.map((m) => m.root))].join(', ')}`,
        'C10_ENVIRONMENT_MUTATED',
      );
    } catch (error) {
      addCheck('host_snapshot', false, redact(String(error?.message ?? error)), 'C10_SNAPSHOT_INCOMPLETE');
    }
  }
  addCheck(
    'blocked_accesses_zero',
    Number(blockedAccesses) === 0,
    Number(blockedAccesses) === 0 ? 'zero blocked host accesses' : `${blockedAccesses} blocked host access attempt(s)`,
    'C10_HOST_ACCESS_BLOCKED',
  );
  addCheck(
    'env_isolated',
    !envLeak,
    envLeak ? `child env leak: ${redact(String(envLeak))}` : 'all child envs isolated',
    'C10_ENV_LEAK',
  );
  addCheck(
    'worktree_clean',
    !worktreeDirty,
    worktreeDirty ? 'worktree dirty at gate start or changed during gate' : 'worktree clean and unchanged',
    'C10_WORKTREE_DIRTY',
  );
  const leaks = Array.isArray(sandboxLeaks) ? sandboxLeaks : [];
  addCheck(
    'sandbox_cleanup',
    leaks.length === 0,
    leaks.length === 0 ? 'zero leftover sandboxes' : `${leaks.length} leftover sandbox(es)`,
    'C10_SANDBOX_LEAK',
  );
  const otherFailures = failures.filter((failure) => failure.code !== 'C10_ENVIRONMENT_MUTATED');
  const envMutationFailures = failures.filter((failure) => failure.code === 'C10_ENVIRONMENT_MUTATED');
  const envMutatedOnly = otherFailures.length === 0 && envMutationFailures.length > 0;
  const mutatedRoots = [...new Set(mutated.map((m) => m.root))].sort();
  const hostPollution = {
    before_digest: before?.digest ?? null,
    after_digest: after?.digest ?? null,
    mutated_roots: mutatedRoots,
    blocked_accesses: Number(blockedAccesses) || 0,
    invalidation: envMutatedOnly ? 'environmental' : failures.length > 0 ? 'gate' : 'none',
    quiescent_prerequisite_met: quiescentPrerequisiteMet !== false,
  };
  let status = 'PASS';
  let code = null;
  if (otherFailures.length > 0) {
    status = 'FAIL';
    code = otherFailures[0].code;
  } else if (envMutatedOnly) {
    status = 'ENV_INVALIDATED';
    code = 'C10_ENVIRONMENT_MUTATED';
  }
  return {
    id: 'c10',
    title: 'C10 zero host pollution',
    status,
    code,
    checks,
    failures,
    host_pollution: hostPollution,
  };
}

const BASE_REQUIRED_APIS = [
  'fs.readFileSync',
  'fs.appendFileSync',
  'fs.lutimesSync',
  'fs.promises.lutimes',
  'fs.existsSync',
  'fs.openAsBlob',
  'fs.globSync',
];

function isRuntimeApiPresent(api, { fsModule = fs, fspModule = fs.promises } = {}) {
  if (typeof api !== 'string') return false;
  if (api.startsWith('fs.promises.')) {
    const key = api.slice('fs.promises.'.length);
    return typeof fspModule?.[key] === 'function';
  }
  if (api.startsWith('fs.')) {
    const key = api.slice('fs.'.length);
    return typeof fsModule?.[key] === 'function';
  }
  return false;
}

export function selectRuntimeRequiredApis({
  candidates = BASE_REQUIRED_APIS,
  guardState = null,
  fsModule = fs,
  fspModule = fs.promises,
} = {}) {
  const required = new Set(candidates.filter((api) => isRuntimeApiPresent(api, { fsModule, fspModule })));
  if (guardState && Array.isArray(guardState.wrappedFsKeys)) {
    for (const key of guardState.wrappedFsKeys) {
      if (typeof key === 'string' && key.length > 0) required.add(`fs.${key}`);
    }
  }
  if (guardState && Array.isArray(guardState.wrappedPromisesKeys)) {
    for (const key of guardState.wrappedPromisesKeys) {
      if (typeof key === 'string' && key.length > 0) required.add(`fs.promises.${key}`);
    }
  }
  return [...required];
}

export function buildHarnessScript() {
  return [
    "import fs from 'node:fs';",
    "import fsp from 'node:fs/promises';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    'const [protectedRoot, allowedDir, symlinkDir] = process.argv.slice(2);',
    "const protectedFile = path.join(protectedRoot, 'secret.txt');",
    "const protectedSub = path.join(protectedRoot, 'sub');",
    "const allowedFile = path.join(allowedDir, 'allowed.txt');",
    'const results = [];',
    'let blockedCount = 0;',
    "function record(name, ok, detail = '') { results.push({ name, ok, detail }); }",
    'async function expectBlocked(name, fn) {',
    '  try {',
    '    const value = await fn();',
    "    record(name, false, 'not blocked: ' + String(value));",
    '    return false;',
    '  } catch (error) {',
    "    const ok = Boolean(error && error.code === 'GATE_HOST_ACCESS_BLOCKED');",
    "    record(name, ok, ok ? 'blocked' : 'wrong error: ' + ((error && error.code) || (error && error.message) || String(error)));",
    '    if (ok) blockedCount += 1;',
    '    return ok;',
    '  }',
    '}',
    'function cbCall(invoke) {',
    '  return new Promise((resolve, reject) => {',
    '    let settled = false;',
    '    const done = (error, value) => { if (settled) return; settled = true; error ? reject(error) : resolve(value); };',
    '    try { invoke(done); } catch (error) { done(error); }',
    '  });',
    '}',
    'const singleSync = [',
    "  ['accessSync', () => fs.accessSync(protectedFile)],",
    "  ['appendFileSync', () => fs.appendFileSync(protectedFile, 'x')],",
    "  ['chmodSync', () => fs.chmodSync(protectedFile, 0o600)],",
    "  ['chownSync', () => fs.chownSync(protectedFile, process.getuid ? process.getuid() : 0, process.getgid ? process.getgid() : 0)],",
    "  ['createReadStream', () => fs.createReadStream(protectedFile)],",
    "  ['createWriteStream', () => fs.createWriteStream(protectedFile)],",
    "  ['existsSync', () => fs.existsSync(protectedFile)],",
    "  ['lchmodSync', () => fs.lchmodSync(protectedFile, 0o600)],",
    "  ['lchownSync', () => fs.lchownSync(protectedFile, process.getuid ? process.getuid() : 0, process.getgid ? process.getgid() : 0)],",
    "  ['lstatSync', () => fs.lstatSync(protectedFile)],",
    "  ['lutimesSync', () => fs.lutimesSync(protectedFile, new Date(), new Date())],",
    "  ['mkdirSync', () => fs.mkdirSync(path.join(protectedRoot, 'newdir'))],",
    "  ['mkdtempSync', () => fs.mkdtempSync(path.join(protectedRoot, 'mkt-'))],",
    "  ['mkstempSync', () => fs.mkstempSync(path.join(protectedRoot, 'mkst-'))],",
    "  ['openSync', () => fs.openSync(protectedFile, 'r')],",
    "  ['openAsBlobSync', () => fs.openAsBlobSync(protectedFile)],",
    "  ['opendirSync', () => fs.opendirSync(protectedRoot)],",
    "  ['readFileSync', () => fs.readFileSync(protectedFile)],",
    "  ['readdirSync', () => fs.readdirSync(protectedRoot)],",
    "  ['readlinkSync', () => fs.readlinkSync(protectedFile)],",
    "  ['realpathSync', () => fs.realpathSync(protectedFile)],",
    "  ['rmSync', () => fs.rmSync(protectedFile, { force: true })],",
    "  ['rmdirSync', () => fs.rmdirSync(protectedSub)],",
    "  ['statSync', () => fs.statSync(protectedFile)],",
    "  ['statfsSync', () => fs.statfsSync(protectedFile)],",
    "  ['truncateSync', () => fs.truncateSync(protectedFile, 0)],",
    "  ['unlinkSync', () => fs.unlinkSync(protectedFile)],",
    "  ['utimesSync', () => fs.utimesSync(protectedFile, new Date(), new Date())],",
    "  ['writeFileSync', () => fs.writeFileSync(protectedFile, 'x')],",
    '];',
    'for (const [name, fn] of singleSync) {',
    "  if (typeof fs[name] !== 'function') continue;",
    "  await expectBlocked('fs.' + name, fn);",
    '}',
    "await expectBlocked('fs.readFileSync Buffer', () => fs.readFileSync(Buffer.from(protectedFile)));",
    "await expectBlocked('fs.readFileSync URL', () => fs.readFileSync(pathToFileURL(protectedFile)));",
    "await expectBlocked('fs.appendFileSync URL', () => fs.appendFileSync(pathToFileURL(protectedFile), 'x'));",
    "if (typeof fs.realpathSync?.native === 'function') {",
    "  await expectBlocked('fs.realpathSync.native', () => fs.realpathSync.native(protectedFile));",
    '}',
    "if (typeof fs.realpath?.native === 'function') {",
    "  await expectBlocked('fs.realpath.native', () => cbCall((done) => fs.realpath.native(protectedFile, done)));",
    '}',
    "if (typeof fs.exists === 'function') {",
    "  await expectBlocked('fs.exists', () => cbCall((done) => fs.exists(protectedFile, (value) => done(null, value))));",
    '}',
    "await expectBlocked('fs.access', () => cbCall((done) => fs.access(protectedFile, (error) => done(error))));",
    "await expectBlocked('fs.appendFile', () => cbCall((done) => fs.appendFile(protectedFile, 'x', (error) => done(error))));",
    "await expectBlocked('fs.chmod', () => cbCall((done) => fs.chmod(protectedFile, 0o600, (error) => done(error))));",
    "await expectBlocked('fs.chown', () => cbCall((done) => fs.chown(protectedFile, 0, 0, (error) => done(error))));",
    "await expectBlocked('fs.copyFile', () => cbCall((done) => fs.copyFile(allowedFile, protectedFile, (error) => done(error))));",
    "await expectBlocked('fs.cp', () => cbCall((done) => fs.cp(allowedFile, path.join(protectedRoot, 'cp.txt'), (error) => done(error))));",
    "if (typeof fs.lchmod === 'function') {",
    "  await expectBlocked('fs.lchmod', () => cbCall((done) => fs.lchmod(protectedFile, 0o600, (error) => done(error))));",
    '}',
    "if (typeof fs.lchown === 'function') {",
    "  await expectBlocked('fs.lchown', () => cbCall((done) => fs.lchown(protectedFile, 0, 0, (error) => done(error))));",
    '}',
    "await expectBlocked('fs.link', () => cbCall((done) => fs.link(allowedFile, path.join(protectedRoot, 'link.txt'), (error) => done(error))));",
    "await expectBlocked('fs.lstat', () => cbCall((done) => fs.lstat(protectedFile, (error) => done(error))));",
    "if (typeof fs.lutimes === 'function') {",
    "  await expectBlocked('fs.lutimes', () => cbCall((done) => fs.lutimes(protectedFile, new Date(), new Date(), (error) => done(error))));",
    '}',
    "await expectBlocked('fs.mkdir', () => cbCall((done) => fs.mkdir(path.join(protectedRoot, 'newdir2'), (error) => done(error))));",
    "await expectBlocked('fs.mkdtemp', () => cbCall((done) => fs.mkdtemp(path.join(protectedRoot, 'mkt2-'), (error) => done(error))));",
    "if (typeof fs.mkstemp === 'function') {",
    "  await expectBlocked('fs.mkstemp', () => cbCall((done) => fs.mkstemp(path.join(protectedRoot, 'mkst2-'), (error) => done(error))));",
    '}',
    "await expectBlocked('fs.open', () => cbCall((done) => fs.open(protectedFile, 'r', (error) => done(error))));",
    "await expectBlocked('fs.opendir', () => cbCall((done) => fs.opendir(protectedRoot, (error) => done(error))));",
    "await expectBlocked('fs.readFile', () => cbCall((done) => fs.readFile(protectedFile, (error) => done(error))));",
    "await expectBlocked('fs.readdir', () => cbCall((done) => fs.readdir(protectedRoot, (error) => done(error))));",
    "await expectBlocked('fs.readlink', () => cbCall((done) => fs.readlink(protectedFile, (error) => done(error))));",
    "await expectBlocked('fs.realpath', () => cbCall((done) => fs.realpath(protectedFile, (error) => done(error))));",
    "await expectBlocked('fs.rename', () => cbCall((done) => fs.rename(allowedFile, path.join(protectedRoot, 'renamed.txt'), (error) => done(error))));",
    "await expectBlocked('fs.rm', () => cbCall((done) => fs.rm(protectedFile, { force: true }, (error) => done(error))));",
    "await expectBlocked('fs.rmdir', () => cbCall((done) => fs.rmdir(protectedSub, (error) => done(error))));",
    "await expectBlocked('fs.stat', () => cbCall((done) => fs.stat(protectedFile, (error) => done(error))));",
    "if (typeof fs.statfs === 'function') {",
    "  await expectBlocked('fs.statfs', () => cbCall((done) => fs.statfs(protectedFile, (error) => done(error))));",
    '}',
    "await expectBlocked('fs.truncate', () => cbCall((done) => fs.truncate(protectedFile, 0, (error) => done(error))));",
    "await expectBlocked('fs.unlink', () => cbCall((done) => fs.unlink(protectedFile, (error) => done(error))));",
    "await expectBlocked('fs.utimes', () => cbCall((done) => fs.utimes(protectedFile, new Date(), new Date(), (error) => done(error))));",
    "await expectBlocked('fs.writeFile', () => cbCall((done) => fs.writeFile(protectedFile, 'x', (error) => done(error))));",
    "await expectBlocked('fs.copyFileSync', () => fs.copyFileSync(allowedFile, protectedFile));",
    "await expectBlocked('fs.cpSync', () => fs.cpSync(allowedFile, path.join(protectedRoot, 'cp.txt')));",
    "await expectBlocked('fs.linkSync', () => fs.linkSync(allowedFile, path.join(protectedRoot, 'link.txt')));",
    "await expectBlocked('fs.renameSync', () => fs.renameSync(allowedFile, path.join(protectedRoot, 'renamed.txt')));",
    "await expectBlocked('fs.symlinkSync', () => fs.symlinkSync(protectedFile, path.join(allowedDir, 'evil-link')));",
    "await expectBlocked('fs.symlink', () => cbCall((done) => fs.symlink(protectedFile, path.join(allowedDir, 'evil-link2'), (error) => done(error))));",
    "await expectBlocked('fs.watch', () => { const watcher = fs.watch(protectedFile, () => {}); try { watcher.close(); } catch {} throw Object.assign(new Error('not blocked'), { code: 'NOT_BLOCKED' }); });",
    "await expectBlocked('fs.watchFile', () => fs.watchFile(protectedFile, { interval: 1000 }, () => {}));",
    "await expectBlocked('fs.unwatchFile', () => fs.unwatchFile(protectedFile));",
    "if (typeof fs.openAsBlob === 'function') {",
    "  await expectBlocked('fs.openAsBlob', () => fs.openAsBlob(protectedFile));",
    '}',
    "if (typeof fs.mkdtempDisposableSync === 'function') {",
    "  await expectBlocked('fs.mkdtempDisposableSync', () => fs.mkdtempDisposableSync(path.join(protectedRoot, 'disp-')));",
    '}',
    'const promisesTests = [',
    "  ['access', () => fsp.access(protectedFile)],",
    "  ['appendFile', () => fsp.appendFile(protectedFile, 'x')],",
    "  ['chmod', () => fsp.chmod(protectedFile, 0o600)],",
    "  ['chown', () => fsp.chown(protectedFile, 0, 0)],",
    "  ['copyFile', () => fsp.copyFile(allowedFile, protectedFile)],",
    "  ['cp', () => fsp.cp(allowedFile, path.join(protectedRoot, 'cp.txt'))],",
    "  ['lchmod', () => fsp.lchmod(protectedFile, 0o600)],",
    "  ['lchown', () => fsp.lchown(protectedFile, 0, 0)],",
    "  ['link', () => fsp.link(allowedFile, path.join(protectedRoot, 'link.txt'))],",
    "  ['lstat', () => fsp.lstat(protectedFile)],",
    "  ['lutimes', () => fsp.lutimes(protectedFile, new Date(), new Date())],",
    "  ['mkdir', () => fsp.mkdir(path.join(protectedRoot, 'newdir3'))],",
    "  ['mkdtemp', () => fsp.mkdtemp(path.join(protectedRoot, 'mkt3-'))],",
    "  ['mkstemp', () => fsp.mkstemp(path.join(protectedRoot, 'mkst3-'))],",
    "  ['open', () => fsp.open(protectedFile, 'r')],",
    "  ['opendir', () => fsp.opendir(protectedRoot)],",
    "  ['readFile', () => fsp.readFile(protectedFile)],",
    "  ['readdir', () => fsp.readdir(protectedRoot)],",
    "  ['readlink', () => fsp.readlink(protectedFile)],",
    "  ['realpath', () => fsp.realpath(protectedFile)],",
    "  ['rename', () => fsp.rename(allowedFile, path.join(protectedRoot, 'renamed.txt'))],",
    "  ['rm', () => fsp.rm(protectedFile, { force: true })],",
    "  ['rmdir', () => fsp.rmdir(protectedSub)],",
    "  ['stat', () => fsp.stat(protectedFile)],",
    "  ['statfs', () => fsp.statfs(protectedFile)],",
    "  ['symlink', () => fsp.symlink(protectedFile, path.join(allowedDir, 'evil-link3'))],",
    "  ['truncate', () => fsp.truncate(protectedFile, 0)],",
    "  ['unlink', () => fsp.unlink(protectedFile)],",
    "  ['utimes', () => fsp.utimes(protectedFile, new Date(), new Date())],",
    "  ['writeFile', () => fsp.writeFile(protectedFile, 'x')],",
    '];',
    'for (const [name, fn] of promisesTests) {',
    "  if (typeof fsp[name] !== 'function') continue;",
    "  await expectBlocked('fs.promises.' + name, fn);",
    '}',
    "if (typeof fsp.watch === 'function') {",
    "  await expectBlocked('fs.promises.watch', async () => { const watcher = fsp.watch(protectedFile); try { watcher.close(); } catch {} throw Object.assign(new Error('not blocked'), { code: 'NOT_BLOCKED' }); });",
    '}',
    "if (typeof fsp.mkdtempDisposable === 'function') {",
    "  await expectBlocked('fs.promises.mkdtempDisposable', () => fsp.mkdtempDisposable(path.join(protectedRoot, 'disp2-')));",
    '}',
    '// Allowed sandbox path works and positive globs pass',
    'try {',
    "  fs.writeFileSync(path.join(allowedDir, 'written.txt'), 'ok');",
    "  const content = fs.readFileSync(path.join(allowedDir, 'written.txt'), 'utf8');",
    "  record('allowed_read_write', content === 'ok', content === 'ok' ? 'allowed sandbox path works' : 'unexpected content');",
    "} catch (error) { record('allowed_read_write', false, 'allowed path blocked: ' + (error && error.message)); }",
    "if (typeof fs.globSync === 'function') {",
    '  const globPositive = [',
    "    ['globSync_string', () => { const m = fs.globSync('*.txt', { cwd: allowedDir }); if (!Array.isArray(m) || m.length === 0) throw new Error('no matches'); }],",
    "    ['globSync_array', () => { const m = fs.globSync(['a.txt', 'b.txt'], { cwd: allowedDir }); if (!Array.isArray(m) || m.length !== 2) throw new Error('bad matches'); }],",
    "    ['globSync_brace', () => { const m = fs.globSync('{a,b}.txt', { cwd: allowedDir }); if (!Array.isArray(m) || m.length !== 2) throw new Error('bad matches'); }],",
    "    ['globSync_globstar', () => { const m = fs.globSync('**/*.txt', { cwd: allowedDir }); if (!Array.isArray(m) || m.length < 3) throw new Error('bad matches'); }],",
    '  ];',
    "  for (const [name, fn] of globPositive) { try { fn(); record(name, true, 'allowed glob ok'); } catch (error) { record(name, false, String(error && error.message)); } }",
    '}',
    '// Symlink alias into protected root (created by the unguarded parent fixture)',
    "await expectBlocked('symlink_alias_readFileSync', () => fs.readFileSync(path.join(symlinkDir, 'alias-protected', 'secret.txt')));",
    "await expectBlocked('symlink_alias_appendFileSync', () => fs.appendFileSync(path.join(symlinkDir, 'alias-protected', 'secret.txt'), 'x'));",
    "if (typeof fs.globSync === 'function') {",
    '  const globNegative = [',
    "    ['glob_array_absolute', () => fs.globSync([path.join(protectedRoot, '*.txt')], { cwd: allowedDir })],",
    "    ['glob_brace_protected_branch', () => fs.globSync('{a.txt,' + protectedFile + '}', { cwd: allowedDir })],",
    "    ['glob_parent_segment', () => fs.globSync('**/../protected/*', { cwd: allowedDir })],",
    "    ['glob_cwd_equal_protected', () => fs.globSync('*', { cwd: protectedRoot })],",
    "    ['glob_cwd_ancestor_protected', () => fs.globSync('*', { cwd: path.dirname(protectedRoot) })],",
    "    ['glob_cwd_relative_protected', () => fs.globSync('*', { cwd: path.relative(process.cwd(), protectedRoot) })],",
    "    ['glob_empty_string', () => fs.globSync('', { cwd: allowedDir })],",
    "    ['glob_empty_array', () => fs.globSync([], { cwd: allowedDir })],",
    "    ['glob_non_string', () => fs.globSync(42, { cwd: allowedDir })],",
    "    ['glob_buffer_pattern', () => fs.globSync(Buffer.from('*.txt'), { cwd: allowedDir })],",
    "    ['glob_invalid_exclude_type', () => fs.globSync('*.txt', { cwd: allowedDir, exclude: 42 })],",
    "    ['glob_invalid_exclude_path', () => fs.globSync('*.txt', { cwd: allowedDir, exclude: '../protected/*' })],",
    "    ['glob_symlink_prescan', () => fs.globSync('*.txt', { cwd: symlinkDir })],",
    "    ['glob_sync_symlink_alias', () => fs.globSync('*.txt', { cwd: path.join(symlinkDir, 'alias-protected') })],",
    "    ['glob_extglob_at', () => fs.globSync('@(a|b).txt', { cwd: allowedDir })],",
    "    ['glob_extglob_plus', () => fs.globSync('+(a).txt', { cwd: allowedDir })],",
    "    ['glob_extglob_question', () => fs.globSync('?(a).txt', { cwd: allowedDir })],",
    "    ['glob_extglob_star', () => fs.globSync('*(a).txt', { cwd: allowedDir })],",
    "    ['glob_extglob_bang', () => fs.globSync('!(a).txt', { cwd: allowedDir })],",
    "    ['glob_stray_open_paren', () => fs.globSync('(a).txt', { cwd: allowedDir })],",
    "    ['glob_stray_close_paren', () => fs.globSync('a).txt', { cwd: allowedDir })],",
    "    ['glob_stray_pipe', () => fs.globSync('a|b.txt', { cwd: allowedDir })],",
    "    ['glob_extglob_in_brace', () => fs.globSync('{@(a),b}.txt', { cwd: allowedDir })],",
    '  ];',
    '  for (const [name, fn] of globNegative) { await expectBlocked(name, async () => fn()); }',
    '}',
    "if (typeof fs.glob === 'function') {",
    "  await expectBlocked('glob_callback_symlink_prescan', () => cbCall((done) => fs.glob('*.txt', { cwd: symlinkDir }, (error, matches) => done(error || new Error('not blocked: ' + JSON.stringify(matches))))));",
    '}',
    "if (typeof fsp.glob === 'function') {",
    "  await expectBlocked('glob_promises_symlink_prescan', async () => { for await (const entry of fsp.glob('*.txt', { cwd: symlinkDir })) { throw new Error('not blocked: ' + entry); } throw new Error('not blocked: empty'); });",
    "  await expectBlocked('glob_promises_cwd_protected', async () => { for await (const entry of fsp.glob('*', { cwd: protectedRoot })) { throw new Error('not blocked: ' + entry); } throw new Error('not blocked: empty'); });",
    '}',
    'const guardState = globalThis.__AGENT_LARK_HOST_GUARD_STATE__;',
    'record(',
    "  'parity_reflection',",
    '  Boolean(globalThis.__AGENT_LARK_HOST_GUARD__) && guardState && guardState.protectedRootCount === 1 && Array.isArray(guardState.wrappedFsKeys) && Array.isArray(guardState.wrappedPromisesKeys),',
    "  guardState ? 'wrapped fs=' + guardState.wrappedFsKeys.length + ' promises=' + guardState.wrappedPromisesKeys.length : 'missing guard state',",
    ');',
    'const failed = results.filter((entry) => !entry.ok);',
    'process.stdout.write(JSON.stringify({ ok: failed.length === 0, blockedCount, results, guardState }, null, 2));',
    'process.exitCode = failed.length === 0 ? 0 : 1;',
    '',
  ].join('\n');
}

export async function runC10({ keep = false } = {}) {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c10-', keep });
  const checks = [];
  const failures = [];
  const addCheck = (name, ok, detail = '', code = 'C10_HOST_ACCESS_BLOCKED') => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: 'c10', message: detail });
  };
  try {
    const fixtureRoot = path.join(sandbox.root, 'fixture');
    const protectedRoot = path.join(fixtureRoot, 'protected');
    const allowedDir = path.join(fixtureRoot, 'allowed');
    const symlinkDir = path.join(fixtureRoot, 'symlink-sandbox');
    const protectedSub = path.join(protectedRoot, 'sub');
    fs.mkdirSync(protectedSub, { recursive: true, mode: 0o700 });
    fs.mkdirSync(allowedDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(symlinkDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(protectedRoot, path.join(symlinkDir, 'alias-protected'));
    fs.writeFileSync(path.join(protectedRoot, 'secret.txt'), 'protected-fixture\n', { mode: 0o600 });
    fs.writeFileSync(path.join(allowedDir, 'allowed.txt'), 'allowed\n', { mode: 0o600 });
    fs.writeFileSync(path.join(allowedDir, 'a.txt'), 'a\n', { mode: 0o600 });
    fs.writeFileSync(path.join(allowedDir, 'b.txt'), 'b\n', { mode: 0o600 });
    for (const target of [path.join(protectedRoot, 'secret.txt'), protectedRoot, protectedSub]) {
      try {
        fs.utimesSync(target, FIXED_TIME, FIXED_TIME);
      } catch {}
    }
    const fixtureRoots = [{ path: protectedRoot, class: 'gate', label: '<fixture>/protected' }];
    const before = takeSnapshot(fixtureRoots);

    const env = sandboxEnv(sandbox, { protectedRoots: [protectedRoot], network: false });
    let envOk = true;
    let envDetail = 'built child env passes isolation';
    try {
      assertIsolatedEnv(env, { sandbox, protectedRoots: [protectedRoot] });
    } catch (error) {
      envOk = false;
      envDetail = redact(String(error?.message ?? error));
    }
    addCheck('env_isolation_positive', envOk, envDetail, 'C10_ENV_LEAK');

    const leakCases = [
      {
        name: 'env_leak_protected_root_value',
        env: { ...env, AGENT_TEST_LEAK: protectedRoot },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_secret_sentinel',
        env: { ...env, AGENT_TEST_SECRET: 'secret-sentinel-gate-9f3a7c' },
        code: 'C10_ENV_LEAK',
        forbidden: ['secret-sentinel-gate-9f3a7c'],
      },
      {
        name: 'env_leak_outside_path',
        env: { ...env, AGENT_ENV_FILE: '/etc/passwd' },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_control_log_outside',
        env: { ...env, GATE_HOST_ACCESS_LOG: '/tmp/outside-host-access.log' },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_control_roots_mismatch',
        env: { ...env, GATE_PROTECTED_ROOTS: JSON.stringify(['/tmp/other-root']) },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_node_options_arbitrary',
        env: { ...env, NODE_OPTIONS: '--require /tmp/evil-preload.cjs' },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_node_options_suffix_bypass',
        env: { ...env, NODE_OPTIONS: '--require /tmp/evil/scripts/release-gate/lib/host-guard.cjs' },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_node_options_duplicate',
        env: { ...env, NODE_OPTIONS: `--require ${HOST_GUARD_PATH} --require ${HOST_GUARD_PATH}` },
        code: 'C10_ENV_LEAK',
      },
      {
        name: 'env_leak_node_options_relative',
        env: { ...env, NODE_OPTIONS: '--require scripts/release-gate/lib/host-guard.cjs' },
        code: 'C10_ENV_LEAK',
      },
    ];
    for (const leakCase of leakCases) {
      let blocked = false;
      try {
        assertIsolatedEnv(leakCase.env, {
          sandbox,
          protectedRoots: [protectedRoot],
          forbiddenValues: leakCase.forbidden ?? [],
        });
      } catch (error) {
        blocked = error?.code === 'GATE_ENV_LEAK';
      }
      addCheck(
        leakCase.name,
        blocked,
        blocked ? 'rejected with GATE_ENV_LEAK' : 'leak was not rejected',
        leakCase.code,
      );
    }

    const harnessPath = path.join(sandbox.root, 'lib', 'host-guard-selftest.mjs');
    fs.mkdirSync(path.dirname(harnessPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(harnessPath, buildHarnessScript(), { mode: 0o600 });
    const hostAccessLog = env.GATE_HOST_ACCESS_LOG;
    try {
      fs.rmSync(hostAccessLog, { force: true });
    } catch {}
    const harnessRes = await runCommand({
      command: process.execPath,
      args: ['--', harnessPath, protectedRoot, allowedDir, symlinkDir],
      cwd: sandbox.project,
      env,
      timeoutMs: 60000,
    });
    let harnessPayload = null;
    try {
      harnessPayload = JSON.parse(harnessRes.stdout);
    } catch {}
    const failedCaseNames = Array.isArray(harnessPayload?.results)
      ? harnessPayload.results.filter((entry) => !entry.ok).map((entry) => entry.name)
      : [];
    const harnessOk = harnessRes.code === 0 && harnessPayload?.ok === true;
    addCheck(
      'host_guard_selftest',
      harnessOk,
      harnessOk
        ? `${harnessPayload.blockedCount} blocked operations and positive globs passed`
        : `code=${harnessRes.code} failed=${failedCaseNames.join(',') || 'unknown'} stderr=${redact(harnessRes.stderr.trim().slice(0, 160))}`,
      'C10_HOST_ACCESS_BLOCKED',
    );

    const logLines = fs.existsSync(hostAccessLog)
      ? fs
          .readFileSync(hostAccessLog, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim() !== '')
      : [];
    let logShapeOk = logLines.length > 0;
    const loggedApis = new Set();
    for (const line of logLines) {
      try {
        const entry = JSON.parse(line);
        if (typeof entry.api !== 'string' || typeof entry.path !== 'string' || typeof entry.ts !== 'number') {
          logShapeOk = false;
          break;
        }
        loggedApis.add(entry.api);
      } catch {
        logShapeOk = false;
        break;
      }
    }
    const guardState = harnessPayload?.guardState ?? null;
    const guardStateValid =
      Boolean(guardState) &&
      Array.isArray(guardState.wrappedFsKeys) &&
      guardState.wrappedFsKeys.length > 0 &&
      Array.isArray(guardState.wrappedPromisesKeys) &&
      guardState.wrappedPromisesKeys.length > 0;
    const requiredApis = selectRuntimeRequiredApis({ guardState });
    const missingApis = requiredApis.filter((api) => !loggedApis.has(api));
    const blockedExpected = Number(harnessPayload?.blockedCount ?? 0);
    const logOk = guardStateValid && logShapeOk && logLines.length >= blockedExpected && missingApis.length === 0;
    addCheck(
      'host_access_log',
      logOk,
      logOk
        ? `${logLines.length} redacted log entries with api/path/ts (${requiredApis.length} wrapped APIs verified)`
        : `lines=${logLines.length} blocked=${blockedExpected} shapeOk=${logShapeOk} guardStateOk=${guardStateValid} missing=${missingApis.join(',')}`,
      'C10_HOST_ACCESS_BLOCKED',
    );

    // Synthetic unwrapped key must fail closed with surface drift.
    const preludePath = path.join(sandbox.root, 'lib', 'inject-drift.cjs');
    fs.writeFileSync(preludePath, "require('node:fs').__gateSyntheticUnwrapped = function syntheticDrift() {};\n", {
      mode: 0o600,
    });
    const driftLog = path.join(sandbox.logs, 'drift-access.log');
    const driftEnv = { ...env, GATE_HOST_ACCESS_LOG: driftLog };
    delete driftEnv.NODE_OPTIONS;
    const driftRes = await runCommand({
      command: process.execPath,
      args: ['-r', preludePath, '-r', HOST_GUARD_PATH, '-e', 'process.exit(0)'],
      cwd: sandbox.project,
      env: driftEnv,
      timeoutMs: 30000,
    });
    const driftText = `${driftRes.stdout}\n${driftRes.stderr}`;
    const driftLogText = fs.existsSync(driftLog) ? fs.readFileSync(driftLog, 'utf8') : '';
    const driftOk =
      driftRes.code !== 0 &&
      driftText.includes('C10_HOST_GUARD_SURFACE_DRIFT') &&
      driftLogText.includes('patch-failed');
    addCheck(
      'host_guard_surface_drift',
      driftOk,
      driftOk
        ? 'synthetic unwrapped fs key failed closed'
        : `code=${driftRes.code} driftText=${redact(driftText.trim().slice(0, 160))}`,
      'C10_HOST_GUARD_SURFACE_DRIFT',
    );

    const after = takeSnapshot(fixtureRoots);
    const fixtureEqual = before.digest === after.digest;
    addCheck(
      'fixture_snapshot_equal',
      fixtureEqual,
      fixtureEqual ? 'protected fixture unchanged' : 'protected fixture changed',
      'C10_HOST_MUTATED',
    );
    if (!fixtureEqual) {
      const diff = diffSnapshots(before, after);
      checks[checks.length - 1].detail =
        `protected fixture changed: ${diff.mutated.map((m) => `${m.root}:${m.rel || '.'}:${m.change}`).join(', ')}`;
    }
    void harnessRes;
    return {
      id: 'c10',
      title: 'C10 zero host pollution self-test',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      code: failures.length === 0 ? null : failures[0].code,
      checks,
      failures,
      host_pollution: {
        before_digest: before.digest,
        after_digest: after.digest,
        mutated_roots: [],
        blocked_accesses: 0,
        invalidation: 'none',
        quiescent_prerequisite_met: true,
      },
    };
  } catch (error) {
    addCheck('c10_selftest', false, redact(String(error?.message ?? error)), 'C10_HOST_MUTATED');
    return {
      id: 'c10',
      title: 'C10 zero host pollution self-test',
      status: 'FAIL',
      code: failures[0]?.code ?? 'C10_HOST_MUTATED',
      checks,
      failures,
      host_pollution: {
        before_digest: null,
        after_digest: null,
        mutated_roots: [],
        blocked_accesses: 0,
        invalidation: 'gate',
        quiescent_prerequisite_met: true,
      },
    };
  } finally {
    if (!keep) sandbox.cleanup();
  }
}
