import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_HASH_BYTES = 1048576;
const MAX_DEPTH = 8;
const PARENT_PATH_ENV_KEYS = [
  'AGENT_ENV_FILE',
  'FEISHU_ENV_FILE',
  'FEISHU_BRIDGE_ENV_FILE',
  'AGENT_HITL_STORE',
  'FEISHU_HITL_STORE',
  'AGENT_LARK_INBOUND_INBOX_DIR',
];

function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJSON(entry)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
}

function labelFor(absPath, { home, repoRoot }) {
  const normalizedHome = path.resolve(home);
  const normalizedRepo = path.resolve(repoRoot);
  if (absPath === normalizedRepo) return '<repo>';
  if (absPath.startsWith(normalizedRepo + path.sep)) {
    return `<repo>/${absPath.slice(normalizedRepo.length + 1)}`;
  }
  if (absPath === normalizedHome) return '~';
  if (absPath.startsWith(normalizedHome + path.sep)) {
    return `~/${absPath.slice(normalizedHome.length + 1)}`;
  }
  return `<env:${path.basename(absPath)}>`;
}

export function protectedRoots({ home = os.homedir(), repoRoot = undefined, env = process.env } = {}) {
  const roots = [];
  const add = (absPath, rootClass, label) => {
    if (typeof absPath !== 'string' || absPath.length === 0) return;
    const resolved = path.resolve(absPath);
    roots.push({
      path: resolved,
      class: rootClass,
      label: label ?? labelFor(resolved, { home, repoRoot }),
    });
  };
  if (repoRoot) {
    const repo = path.resolve(repoRoot);
    add(path.join(repo, '.loopx'), 'gate', '<repo>/.loopx');
    add(path.join(repo, '.env'), 'gate', '<repo>/.env');
    add(path.join(repo, '.runtime'), 'gate', '<repo>/.runtime');
    add(path.join(repo, '.loopx', 'registry.json'), 'gate', '<repo>/.loopx/registry.json');
  }
  add(path.join(home, '.loopx', 'registry.global.json'), 'gate', '~/.loopx/registry.global.json');
  for (const [rootClass, rel] of [
    ['environment', '.codex'],
    ['environment', '.claude'],
    ['environment', '.cursor'],
    ['environment', path.join('.config', 'agent-lark-ui')],
    ['environment', path.join('Library', 'LaunchAgents')],
    ['environment', path.join('Library', 'Launch' + 'Daemons')],
    ['environment', path.join('.config', 'systemd', 'user')],
    ['environment', '.loopx'],
  ]) {
    add(path.join(home, rel), rootClass);
  }
  for (const key of PARENT_PATH_ENV_KEYS) {
    const raw = env?.[key];
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const resolved = path.resolve(raw.trim());
    const label = labelFor(resolved, { home, repoRoot });
    add(resolved, 'environment', label === `<env:${path.basename(resolved)}>` ? `<env:${key}>` : label);
  }
  const seen = new Map();
  for (const root of roots) {
    const existing = seen.get(root.path);
    if (!existing || (existing.class === 'environment' && root.class === 'gate')) {
      seen.set(root.path, root);
    }
  }
  return [...seen.values()].sort((a, b) => {
    if (a.class !== b.class) return a.class === 'gate' ? -1 : 1;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return 0;
  });
}

function normalizeRoots(roots) {
  return (roots ?? []).map((root) => {
    if (typeof root === 'string') {
      return { path: path.resolve(root), class: 'gate', label: path.basename(path.resolve(root)) || root };
    }
    return {
      path: path.resolve(root.path),
      class: root.class ?? 'gate',
      label: root.label ?? path.basename(path.resolve(root.path)),
    };
  });
}

function hashEntry(fullPath, size) {
  if (size > MAX_HASH_BYTES) return undefined;
  try {
    const hash = createHash('sha256');
    hash.update(fs.readFileSync(fullPath));
    return hash.digest('hex');
  } catch {
    return undefined;
  }
}

function snapshotRoot(root) {
  const record = {
    label: root.label,
    root_class: root.class,
    exists: false,
    entries: [],
    truncated: false,
    error_code: null,
  };
  let stat;
  try {
    stat = fs.lstatSync(root.path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return record;
    record.truncated = true;
    record.error_code = error?.code ?? 'SNAPSHOT_ERROR';
    return record;
  }
  record.exists = true;
  const walk = (fullPath, rel, depth) => {
    if (record.truncated) return;
    if (depth > MAX_DEPTH) {
      record.truncated = true;
      record.error_code = 'MAX_DEPTH';
      return;
    }
    let st;
    try {
      st = fs.lstatSync(fullPath);
    } catch (error) {
      record.truncated = true;
      record.error_code = error?.code ?? 'SNAPSHOT_ERROR';
      return;
    }
    const type = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    const entry = {
      rel,
      type,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mode: st.mode,
    };
    if (type === 'file') {
      const sha = hashEntry(fullPath, st.size);
      if (sha !== undefined) entry.sha256 = sha;
    }
    record.entries.push(entry);
    if (type === 'dir') {
      let names;
      try {
        names = fs.readdirSync(fullPath);
      } catch (error) {
        record.truncated = true;
        record.error_code = error?.code ?? 'SNAPSHOT_ERROR';
        return;
      }
      names.sort();
      for (const name of names) {
        walk(path.join(fullPath, name), rel ? `${rel}/${name}` : name, depth + 1);
        if (record.truncated) return;
      }
    }
  };
  walk(root.path, '', 0);
  record.entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return record;
}

export function takeSnapshot(roots, { allowTruncated = false } = {}) {
  const normalized = normalizeRoots(roots);
  const records = normalized.map((root) => ({ ...snapshotRoot(root), path: root.path }));
  const digestInput = records.map(({ path: _path, ...rest }) => rest);
  const digest = createHash('sha256').update(canonicalJSON(digestInput)).digest('hex');
  const snapshot = { roots: records, digest };
  const truncated = records.filter((record) => record.truncated);
  if (truncated.length > 0 && !allowTruncated) {
    /** @type {Error & { code?: string; snapshot?: unknown }} */
    const error = new Error(`host snapshot incomplete: ${truncated.map((r) => r.label).join(', ')}`);
    error.code = 'C10_SNAPSHOT_INCOMPLETE';
    error.snapshot = snapshot;
    throw error;
  }
  return snapshot;
}

export function diffSnapshots(before, after) {
  const mutated = [];
  const count = Math.max(before?.roots?.length ?? 0, after?.roots?.length ?? 0);
  for (let index = 0; index < count; index += 1) {
    const left = before?.roots?.[index];
    const right = after?.roots?.[index];
    const label = right?.label ?? left?.label ?? `root-${index}`;
    const rootClass = right?.root_class ?? left?.root_class ?? 'gate';
    const leftExists = Boolean(left?.exists);
    const rightExists = Boolean(right?.exists);
    if (!leftExists && !rightExists) continue;
    if (!leftExists && rightExists) {
      mutated.push({ root_index: index, root: label, rootClass, rel: '', change: 'added' });
      continue;
    }
    if (leftExists && !rightExists) {
      mutated.push({ root_index: index, root: label, rootClass, rel: '', change: 'removed' });
      continue;
    }
    if (fromEntries(left).length > 0 && left.entries.length === 0 && right.entries.length === 0) continue;
    const leftMap = new Map(left.entries.map((entry) => [entry.rel, entry]));
    const rightMap = new Map(right.entries.map((entry) => [entry.rel, entry]));
    const rels = [...new Set([...leftMap.keys(), ...rightMap.keys()])].sort();
    for (const rel of rels) {
      const a = leftMap.get(rel);
      const b = rightMap.get(rel);
      if (!a && b) {
        mutated.push({ root_index: index, root: label, rootClass, rel, change: 'added' });
        continue;
      }
      if (a && !b) {
        mutated.push({ root_index: index, root: label, rootClass, rel, change: 'removed' });
        continue;
      }
      if (!a || !b) continue;
      if (a.type !== b.type) {
        mutated.push({ root_index: index, root: label, rootClass, rel, change: 'type' });
        continue;
      }
      for (const field of ['size', 'mtimeMs', 'mode', 'sha256']) {
        if (a[field] !== b[field]) {
          mutated.push({
            root_index: index,
            root: label,
            rootClass,
            rel,
            change: field === 'mtimeMs' ? 'mtime' : field === 'sha256' ? 'sha256' : field,
          });
        }
      }
    }
  }
  mutated.sort((a, b) => {
    if (a.root_index !== b.root_index) return a.root_index - b.root_index;
    if (a.rel !== b.rel) return a.rel < b.rel ? -1 : 1;
    return a.change < b.change ? -1 : a.change > b.change ? 1 : 0;
  });
  const byClass = { gate: [], environment: [] };
  for (const item of mutated) {
    if (item.rootClass === 'environment') byClass.environment.push(item);
    else byClass.gate.push(item);
  }
  return { mutated, byClass };
}

function fromEntries(record) {
  return Array.isArray(record?.entries) ? record.entries : [];
}
