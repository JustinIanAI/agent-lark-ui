import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from '../lib/sandbox.mjs';
import { packTarball } from '../lib/tarball.mjs';
import { C9_EVIDENCE_PATTERNS, RELEASE_DOCS_SANITIZATION_PATTERNS } from '../../lib/secret-patterns.mjs';

const START = '<!-- C9-SIGNOFF:START -->';
const END = '<!-- C9-SIGNOFF:END -->';
const FORBIDDEN = C9_EVIDENCE_PATTERNS;

function extractBlock(text) {
  const startIndex = text.indexOf(START);
  const endIndex = text.indexOf(END);
  if (startIndex === -1 || endIndex === -1 || endIndex <= startIndex) return null;
  return text.slice(startIndex + START.length, endIndex).trim();
}

function parseSignoff(text) {
  const result = {
    sha: null,
    commit: null,
    date: null,
    role: null,
    checkpoints: {},
    n: null,
    accounting: {},
    sanitization: null,
    pending: false,
    parseErrors: [],
  };
  const block = extractBlock(text);
  if (block === null) return { block: null, result };
  result.block = block;
  if (/\bPENDING\b/.test(block)) {
    result.pending = true;
    return { block, result };
  }
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    let match = /^-\s+Tarball SHA-256:\s*`?([0-9a-fA-F]{64})`?\s*$/.exec(line);
    if (match) {
      result.sha = match[1].toLowerCase();
      continue;
    }
    match = /^-\s+Tarball source commit:\s*`?([0-9a-fA-F]{40})`?\s*$/.exec(line);
    if (match) {
      result.commit = match[1].toLowerCase();
      continue;
    }
    match = /^-\s+Sign-off date \(UTC\):\s*`?(\d{4}-\d{2}-\d{2})`?\s*$/.exec(line);
    if (match) {
      result.date = match[1];
      continue;
    }
    match = /^-\s+Operator role:\s*`?([A-Za-z]+)`?\s*$/.exec(line);
    if (match) {
      result.role = match[1];
      continue;
    }
    match = /^-\s+Checkpoint 1 \(Card 2\.0 live delivery\):\s*(PASS|FAIL)\s*$/.exec(line);
    if (match) {
      result.checkpoints[1] = match[1];
      continue;
    }
    match = /^-\s+Checkpoint 2 \(Interactive callback zero 200672\):\s*(PASS|FAIL)\s*$/.exec(line);
    if (match) {
      result.checkpoints[2] = match[1];
      continue;
    }
    match = /^-\s+Checkpoint 3 \(Wave 3\.5 pr-review fidelity and store readback\):\s*(PASS|FAIL)\s*$/.exec(line);
    if (match) {
      result.checkpoints[3] = match[1];
      continue;
    }
    match = /^-\s+Checkpoint 4 \(Busy-period Pull drain zero loss, N=(\d+)\):\s*(PASS|FAIL)\s*$/.exec(line);
    if (match) {
      result.n = Number.parseInt(match[1], 10);
      result.checkpoints[4] = match[2];
      continue;
    }
    match = /^-\s+Checkpoint 4 accounting:\s*(.+)$/.exec(line);
    if (match) {
      for (const part of match[1].split(',')) {
        const pair = /^\s*([a-z_]+)=(\d+)\s*$/.exec(part);
        if (pair) result.accounting[pair[1]] = Number.parseInt(pair[2], 10);
      }
      continue;
    }
    match = /^-\s+Sanitization confirmation:\s*(.+)$/.exec(line);
    if (match) {
      result.sanitization = match[1].trim();
      continue;
    }
    result.parseErrors.push(line.slice(0, 120));
  }
  if (result.sha === null) result.parseErrors.push('missing 64-hex Tarball SHA-256');
  if (result.commit === null) result.parseErrors.push('missing 40-hex Tarball source commit');
  if (result.date === null) {
    result.parseErrors.push('missing ISO sign-off date');
  } else {
    const parsedDate = Date.parse(`${result.date}T00:00:00Z`);
    if (!Number.isFinite(parsedDate) || new Date(parsedDate).toISOString().slice(0, 10) !== result.date) {
      result.parseErrors.push('invalid sign-off date');
    }
  }
  if (result.role !== 'owner') result.parseErrors.push('operator role must be owner');
  for (const index of [1, 2, 3, 4]) {
    if (result.checkpoints[index] !== 'PASS') result.parseErrors.push(`checkpoint ${index} not PASS`);
  }
  if (!Number.isInteger(result.n) || result.n < 1) result.parseErrors.push('checkpoint 4 N must be an integer >= 1');
  const requiredAccounting = [
    'bridge_dispatched_unique_count',
    'manual_cli_claimed_count',
    'manual_mcp_claimed_count',
    'acked_count',
    'dead_letter',
    'final_peek_total_batches',
  ];
  for (const key of requiredAccounting) {
    if (!Number.isInteger(result.accounting[key]) || result.accounting[key] < 0) {
      result.parseErrors.push(`accounting ${key} missing or invalid`);
    }
  }
  if (result.parseErrors.length === 0) {
    const sum =
      result.accounting.bridge_dispatched_unique_count +
      result.accounting.manual_cli_claimed_count +
      result.accounting.manual_mcp_claimed_count;
    if (sum !== result.accounting.acked_count || result.accounting.acked_count !== result.n) {
      result.parseErrors.push('accounting sum must equal acked_count and N');
    }
    if (result.accounting.dead_letter !== 0) result.parseErrors.push('dead_letter must be 0');
    if (result.accounting.final_peek_total_batches !== 0) result.parseErrors.push('final_peek_total_batches must be 0');
  }
  if (!result.sanitization || result.sanitization.length < 8) {
    result.parseErrors.push('sanitization confirmation missing');
  }
  return { block, result };
}

function scanForbidden(text, patterns = FORBIDDEN) {
  return patterns.filter((entry) => entry.re.test(text)).map((entry) => entry.name);
}

async function git(repoRoot, args) {
  return runCommand({ command: 'git', args, cwd: repoRoot, env: process.env, timeoutMs: 30000 });
}

async function isShallowRepository(repoRoot) {
  try {
    const res = await git(repoRoot, ['rev-parse', '--is-shallow-repository']);
    return res.code === 0 && res.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function detectPostReleaseBranch(repoRoot, version, releaseNotesRel) {
  const tag = `v${version}`;
  try {
    const tagRes = await git(repoRoot, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
    if (tagRes.code !== 0) return { postRelease: null, unresolvedHistory: true };
    const tagCommit = tagRes.stdout.trim();
    if (!tagCommit) return { postRelease: null, unresolvedHistory: true };

    const headRes = await git(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    if (headRes.code !== 0) return { postRelease: null, unresolvedHistory: true };
    const headCommit = headRes.stdout.trim();
    if (!headCommit) return { postRelease: null, unresolvedHistory: true };
    if (headCommit === tagCommit) return { postRelease: null, unresolvedHistory: false };

    const ancestorRes = await git(repoRoot, ['merge-base', '--is-ancestor', tagCommit, headCommit]);
    if (ancestorRes.code !== 0) return { postRelease: null, unresolvedHistory: true };

    const countRes = await git(repoRoot, ['rev-list', '--count', `${tagCommit}..${headCommit}`]);
    if (countRes.code !== 0) return { postRelease: null, unresolvedHistory: true };
    const commitsAhead = Number.parseInt(countRes.stdout.trim(), 10);
    if (!Number.isInteger(commitsAhead) || commitsAhead < 1) {
      return { postRelease: null, unresolvedHistory: false };
    }

    const diffRes = await git(repoRoot, ['diff', '--name-only', `${tagCommit}..${headCommit}`]);
    if (diffRes.code !== 0) return { postRelease: null, unresolvedHistory: true };
    const changed = diffRes.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    const hasNonNotesChanges = changed.some((entry) => entry !== releaseNotesRel);
    if (!hasNonNotesChanges) return { postRelease: null, unresolvedHistory: false };

    return { postRelease: { tag, tagCommit, commitsAhead }, unresolvedHistory: false };
  } catch {
    return { postRelease: null, unresolvedHistory: true };
  }
}

export async function runC9({
  repoRoot = undefined,
  final = false,
  checkEvidence = false,
  expectTarballSha256 = null,
  expectSourceCommit = null,
  keep = false,
  protectedRoots = [],
} = {}) {
  const checks = [];
  const failures = [];
  const addCheck = (name, ok, detail = '', code = 'C9_EVIDENCE_PENDING') => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: 'c9', message: detail });
  };
  let status = 'PASS';
  let code = null;
  let blockedAccesses = 0;
  const pkgPath = path.join(repoRoot, 'package.json');
  let version = '1.0.0';
  try {
    version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  } catch {}
  const releaseNotesRel = `docs/releases/v${version}.md`;
  const notesPath = path.join(repoRoot, 'docs', 'releases', `v${version}.md`);
  const expectedSha = typeof expectTarballSha256 === 'string' ? expectTarballSha256.trim().toLowerCase() : null;
  const expectedCommit = typeof expectSourceCommit === 'string' ? expectSourceCommit.trim().toLowerCase() : null;

  let text = '';
  const exists = fs.existsSync(notesPath);
  if (exists) text = fs.readFileSync(notesPath, 'utf8');

  let shallowCheckoutHint = null;
  if (!expectedSha && !expectedCommit) {
    const { postRelease, unresolvedHistory } = await detectPostReleaseBranch(repoRoot, version, releaseNotesRel);
    if (postRelease !== null) {
      const block = extractBlock(text);
      const forbidden = [
        ...new Set([
          ...(block !== null ? scanForbidden(block, C9_EVIDENCE_PATTERNS) : []),
          ...scanForbidden(text, RELEASE_DOCS_SANITIZATION_PATTERNS),
        ]),
      ];
      const sanitized = forbidden.length === 0;
      addCheck(
        'sanitization',
        sanitized,
        sanitized ? 'no credentials, ids, webhooks, or host paths' : `forbidden patterns: ${forbidden.join(', ')}`,
        'C9_EVIDENCE_SANITIZATION',
      );
      checks.push({
        name: 'post_release_branch',
        status: 'SKIP',
        detail: `HEAD is ${postRelease.commitsAhead} commit(s) ahead of tag ${postRelease.tag} (${postRelease.tagCommit}) with non-release-notes changes; skipping C9 pending, delta_scope, and fresh_pack checks`,
      });
      if (!sanitized) {
        status = 'FAIL';
        code = 'C9_EVIDENCE_SANITIZATION';
      } else {
        status = 'SKIP';
        code = 'C9_POST_RELEASE_BRANCH';
      }
      return {
        blockedAccesses,
        id: 'c9',
        title: 'C9 owner sign-off evidence and immutable tarball',
        status,
        code: failures.length > 0 ? failures[0].code : code,
        checks,
        failures,
      };
    }
    if (unresolvedHistory && (await isShallowRepository(repoRoot))) {
      shallowCheckoutHint = `shallow git checkout detected; post-release detection requires full git history and tags (e.g. fetch-depth: 0, fetch-tags: true) to resolve tag v${version} and ancestry`;
    }
  }

  const { block, result } = parseSignoff(text);
  const blockUsable = block !== null && !result.pending && result.parseErrors.length === 0;

  if (block === null || result.pending) {
    const baseReason = block === null ? 'evidence block missing' : 'evidence block contains PENDING';
    const reason = shallowCheckoutHint ? `${baseReason} (${shallowCheckoutHint})` : baseReason;
    if (final) {
      addCheck('evidence_block', false, reason, 'C9_EVIDENCE_PENDING');
      status = 'FAIL';
      code = 'C9_EVIDENCE_PENDING';
    } else {
      addCheck('evidence_block', true, `${reason}; MANUAL_PENDING until owner sign-off`, null);
      status = 'MANUAL_PENDING';
      code = 'MANUAL_PENDING';
    }
  } else if (!blockUsable) {
    const baseReason = result.parseErrors.join('; ');
    const reason = shallowCheckoutHint ? `${baseReason} (${shallowCheckoutHint})` : baseReason;
    addCheck('evidence_block', false, reason, 'C9_EVIDENCE_PENDING');
    status = 'FAIL';
    code = 'C9_EVIDENCE_PENDING';
  } else {
    addCheck(
      'evidence_block',
      true,
      `H1=${result.commit.slice(0, 12)} tarball=${result.sha.slice(0, 12)} N=${result.n} owner sign-off`,
    );
  }

  if (block !== null) {
    const forbidden = scanForbidden(block);
    const sanitized = forbidden.length === 0;
    addCheck(
      'sanitization',
      sanitized,
      sanitized ? 'no credentials, ids, webhooks, or host paths' : `forbidden patterns: ${forbidden.join(', ')}`,
      'C9_EVIDENCE_SANITIZATION',
    );
    if (!sanitized) {
      status = 'FAIL';
      code = code ?? 'C9_EVIDENCE_SANITIZATION';
    }
    if (!result.pending && result.parseErrors.length > 0 && blockUsable !== true && status === 'PASS') {
      status = 'FAIL';
      code = code ?? 'C9_EVIDENCE_PENDING';
    }
  }

  if (blockUsable) {
    if (expectedSha) {
      const equal = result.sha === expectedSha;
      addCheck(
        'tarball_sha_matches_expected',
        equal,
        equal ? 'recorded SHA-256 equals expected' : 'recorded tarball SHA-256 differs from expected',
        'C9_TARBALL_SHA_MISMATCH',
      );
      if (!equal) {
        status = 'FAIL';
        code = code ?? 'C9_TARBALL_SHA_MISMATCH';
      }
    }
    if (expectedCommit) {
      const equal = result.commit === expectedCommit;
      addCheck(
        'source_commit_matches_expected',
        equal,
        equal ? 'H1 equals expected commit' : 'H1 differs from expected commit',
        'C9_COMMIT_MISMATCH',
      );
      if (!equal) {
        status = 'FAIL';
        code = code ?? 'C9_COMMIT_MISMATCH';
      }
    }

    // Delta scope: H1..HEAD may touch only the release notes file.
    if (status !== 'MANUAL_PENDING') {
      const hasH1 = (await git(repoRoot, ['cat-file', '-e', `${result.commit}^{commit}`])).code === 0;
      if (!hasH1) {
        addCheck(
          'delta_scope',
          false,
          'H1 not present in local git history; cannot verify H1..HEAD delta scope',
          'C9_COMMIT_MISMATCH',
        );
        status = 'FAIL';
        code = code ?? 'C9_COMMIT_MISMATCH';
      } else {
        const head = await git(repoRoot, ['rev-parse', 'HEAD']);
        const headSha = head.code === 0 ? head.stdout.trim() : '';
        if (head.code !== 0 || headSha === '') {
          addCheck('delta_scope', false, 'git rev-parse HEAD failed', 'C9_DELTA_SCOPE_INVALID');
          status = 'FAIL';
          code = code ?? 'C9_DELTA_SCOPE_INVALID';
        } else if (headSha === result.commit) {
          addCheck('delta_scope', true, 'H1 equals HEAD; no delta');
        } else {
          const diff = await git(repoRoot, ['diff', '--name-only', `${result.commit}..HEAD`]);
          const changed =
            diff.code === 0
              ? diff.stdout
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(Boolean)
                  .sort()
              : null;
          const deltaOk = diff.code === 0 && changed !== null && changed.length === 1 && changed[0] === releaseNotesRel;
          const deltaDetail = deltaOk
            ? `H1..HEAD touches only ${releaseNotesRel}`
            : `H1..HEAD changed: ${changed === null ? 'git diff failed' : changed.join(', ') || '(none)'}`;
          addCheck('delta_scope', deltaOk, deltaDetail, 'C9_DELTA_SCOPE_INVALID');
          if (!deltaOk) {
            status = 'FAIL';
            code = code ?? 'C9_DELTA_SCOPE_INVALID';
          }
        }
      }
    }

    // Fresh pack equality from current HEAD.
    const shouldPack = checkEvidence || final || Boolean(expectedSha);
    if (shouldPack) {
      const targetSha = expectedSha ?? result.sha;
      const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-c9-', keep });
      try {
        const env = sandboxEnv(sandbox, { network: false, protectedRoots });
        assertIsolatedEnv(env, { sandbox, protectedRoots });
        let packed = null;
        try {
          packed = await packTarball({ repoRoot, destDir: sandbox.pack, env });
        } catch (error) {
          addCheck(
            'fresh_pack',
            false,
            `fresh pack failed: ${redact(String(error?.message ?? error))}`,
            'C9_PUBLISH_TARBALL_MISMATCH',
          );
          status = 'FAIL';
          code = code ?? 'C9_PUBLISH_TARBALL_MISMATCH';
        }
        if (packed) {
          const entries = Array.isArray(packed.files) ? packed.files : [];
          const notesPacked = entries.some(
            (entry) => (typeof entry === 'string' ? entry : entry?.path) === releaseNotesRel,
          );
          const equal = packed.sha256 === targetSha && !notesPacked;
          addCheck(
            'fresh_pack',
            equal,
            equal
              ? `fresh pack SHA-256 matches target (${targetSha.slice(0, 12)}) and excludes ${releaseNotesRel}`
              : notesPacked
                ? `${releaseNotesRel} was included in the fresh pack`
                : `fresh pack SHA-256 ${packed.sha256.slice(0, 12)} differs from target ${targetSha.slice(0, 12)}`,
            'C9_PUBLISH_TARBALL_MISMATCH',
          );
          if (!equal) {
            status = 'FAIL';
            code = code ?? 'C9_PUBLISH_TARBALL_MISMATCH';
          }
        }
      } catch (error) {
        addCheck(
          'fresh_pack',
          false,
          `fresh pack setup failed: ${redact(String(error?.message ?? error))}`,
          'C9_PUBLISH_TARBALL_MISMATCH',
        );
        status = 'FAIL';
        code = code ?? 'C9_PUBLISH_TARBALL_MISMATCH';
      } finally {
        blockedAccesses += readHostAccessLog(sandbox).length;
        if (!keep) sandbox.cleanup();
      }
    }
  } else if (expectedSha && !final && block === null) {
    addCheck('tarball_sha_matches_expected', true, 'no signed block; pending');
  }

  if (failures.length > 0 && status !== 'ENV_INVALIDATED') {
    status = 'FAIL';
    code = failures[0].code;
  }
  return {
    blockedAccesses,
    id: 'c9',
    title: 'C9 owner sign-off evidence and immutable tarball',
    status,
    code: failures.length > 0 ? failures[0].code : code,
    checks,
    failures,
  };
}
