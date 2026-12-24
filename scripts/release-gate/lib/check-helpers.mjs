/**
 * Shared zero-dependency helper utilities for release-gate check stages (C5-C8).
 * Imports only Node built-in modules (`node:fs` and `node:path`).
 */

import fs from 'node:fs';
import path from 'node:path';

export function sortedKeys(value) {
  return Object.keys(value ?? {}).sort();
}

export function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

export function createStageCollector({
  id,
  title,
  defaultFailureCode,
  includeCode = false,
}) {
  const checks = [];
  const failures = [];

  const addCheck = (name, ok, detail = '', code = defaultFailureCode) => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: id, message: detail });
  };

  const finalize = (blockedAccesses = 0) => {
    const result = {
      blockedAccesses,
      id,
      title,
      status: failures.length === 0 ? 'PASS' : 'FAIL',
    };
    if (includeCode) {
      result.code = failures.length === 0 ? null : failures[0].code;
    }
    result.checks = checks;
    result.failures = failures;
    return result;
  };

  return { checks, failures, addCheck, finalize };
}
