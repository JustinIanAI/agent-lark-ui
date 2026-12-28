import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const EXPECTED_TAG_PUSH_GUARD = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";
const TAG_GATED_JOBS = ['attest', 'publish-npm', 'github-release'];
const DRY_RUN_READONLY_JOBS = ['verify-and-pack', 'release-gate'];

/**
 * Strip an inline YAML comment outside single/double quotes.
 * @param {string} raw
 * @returns {string}
 */
function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

/**
 * Parse a simple inline YAML flow mapping like `{}` or `{ contents: read }`.
 * @param {string} value
 * @returns {Record<string, string> | null}
 */
function parseFlowMapping(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  /** @type {Record<string, string>} */
  const result = {};
  if (!inner) {
    return result;
  }
  for (const entry of inner.split(',')) {
    const sep = entry.indexOf(':');
    if (sep === -1) {
      continue;
    }
    const key = entry.slice(0, sep).trim();
    const val = entry.slice(sep + 1).trim();
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

/**
 * Parse top-level permissions and job-level `if`, `needs`, and `permissions`
 * from a GitHub Actions workflow YAML file.
 * @param {string} yamlText
 */
function parseWorkflowJobs(yamlText) {
  const lines = yamlText.split(/\r?\n/);

  /** @type {Record<string, string> | null} */
  let topLevelPermissions = null;
  /** @type {Record<string, { ifCondition: string | null, needs: string[], permissions: Record<string, string> | null }>} */
  const jobs = {};

  let inTopPermissions = false;
  let inJobs = false;
  /** @type {string | null} */
  let currentJob = null;
  /** @type {'needs' | 'permissions' | null} */
  let currentJobSubBlock = null;
  /** @type {number | null} */
  let blockScalarIndent = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;

    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = null;
    }

    if (indent === 0) {
      inTopPermissions = false;
      inJobs = false;
      currentJob = null;
      currentJobSubBlock = null;

      if (trimmed === 'jobs:') {
        inJobs = true;
      } else if (trimmed.startsWith('permissions:')) {
        const rest = stripInlineComment(trimmed.slice('permissions:'.length));
        if (rest) {
          topLevelPermissions = parseFlowMapping(rest);
        } else {
          topLevelPermissions = {};
          inTopPermissions = true;
        }
      }
      continue;
    }

    if (inTopPermissions && indent === 2) {
      const sep = trimmed.indexOf(':');
      if (sep !== -1 && topLevelPermissions) {
        const key = trimmed.slice(0, sep).trim();
        const val = stripInlineComment(trimmed.slice(sep + 1));
        topLevelPermissions[key] = val;
      }
      continue;
    }

    if (!inJobs) {
      continue;
    }

    if (indent === 2 && trimmed.endsWith(':')) {
      currentJob = trimmed.slice(0, -1).trim();
      currentJobSubBlock = null;
      jobs[currentJob] = {
        ifCondition: null,
        needs: [],
        permissions: null,
      };
      continue;
    }

    if (!currentJob) {
      continue;
    }

    if (indent === 4) {
      currentJobSubBlock = null;
      const sep = trimmed.indexOf(':');
      if (sep === -1) {
        continue;
      }
      const key = trimmed.slice(0, sep).trim();
      const rest = stripInlineComment(trimmed.slice(sep + 1));

      if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
        blockScalarIndent = indent;
        continue;
      }

      if (key === 'if') {
        jobs[currentJob].ifCondition = rest;
      } else if (key === 'needs') {
        if (!rest) {
          currentJobSubBlock = 'needs';
        } else if (rest.startsWith('[') && rest.endsWith(']')) {
          jobs[currentJob].needs = rest
            .slice(1, -1)
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
        } else {
          jobs[currentJob].needs = [rest];
        }
      } else if (key === 'permissions') {
        if (!rest) {
          jobs[currentJob].permissions = {};
          currentJobSubBlock = 'permissions';
        } else {
          jobs[currentJob].permissions = parseFlowMapping(rest);
        }
      }
      continue;
    }

    if (indent === 6 && currentJobSubBlock === 'needs' && trimmed.startsWith('- ')) {
      jobs[currentJob].needs.push(stripInlineComment(trimmed.slice(2)));
      continue;
    }

    if (indent === 6 && currentJobSubBlock === 'permissions') {
      const sep = trimmed.indexOf(':');
      if (sep !== -1 && jobs[currentJob].permissions) {
        const key = trimmed.slice(0, sep).trim();
        const val = stripInlineComment(trimmed.slice(sep + 1));
        jobs[currentJob].permissions[key] = val;
      }
      continue;
    }

    if (indent >= 6) {
      const sep = trimmed.indexOf(':');
      if (sep !== -1) {
        const rest = stripInlineComment(trimmed.slice(sep + 1));
        if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
          blockScalarIndent = indent;
        }
      }
    }
  }

  return { topLevelPermissions, jobs };
}

/**
 * Validate release workflow tag-push guards and read-only dry-run permissions.
 * @param {string} yamlText
 */
function assertReleaseWorkflowGuards(yamlText) {
  const { topLevelPermissions, jobs } = parseWorkflowJobs(yamlText);

  assert.deepEqual(topLevelPermissions, {}, 'release.yml must declare top-level permissions: {}');

  for (const jobName of TAG_GATED_JOBS) {
    const job = jobs[jobName];
    assert.ok(job, `Expected job '${jobName}' in .github/workflows/release.yml`);
    assert.equal(
      job.ifCondition,
      EXPECTED_TAG_PUSH_GUARD,
      `Job '${jobName}' must enforce tag-push guard: ${EXPECTED_TAG_PUSH_GUARD}`,
    );
  }

  for (const jobName of DRY_RUN_READONLY_JOBS) {
    const job = jobs[jobName];
    assert.ok(job, `Expected job '${jobName}' in .github/workflows/release.yml`);
    assert.equal(
      job.ifCondition,
      null,
      `Job '${jobName}' must not be tag-gated so workflow_dispatch dry runs execute validation`,
    );
    assert.deepEqual(
      job.permissions,
      { contents: 'read' },
      `Job '${jobName}' must remain strictly read-only (contents: read)`,
    );
  }

  assert.deepEqual(jobs.attest.needs, ['verify-and-pack', 'release-gate']);
  assert.deepEqual(jobs['publish-npm'].needs, ['verify-and-pack', 'release-gate', 'attest']);
  assert.deepEqual(jobs['github-release'].needs, ['verify-and-pack', 'publish-npm']);
}

test('release.yml gates attest, publish-npm, and github-release on semver tag pushes while dry-run jobs stay read-only', () => {
  const workflowText = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
  assertReleaseWorkflowGuards(workflowText);
});

test('workflow guard rejects an attest job missing the tag-push if condition', () => {
  const workflowText = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
  const unguarded = workflowText.replace(
    `  attest:\n    name: Attest build provenance\n    needs:\n      - verify-and-pack\n      - release-gate\n    if: ${EXPECTED_TAG_PUSH_GUARD}\n`,
    '  attest:\n    name: Attest build provenance\n    needs:\n      - verify-and-pack\n      - release-gate\n',
  );
  assert.notEqual(unguarded, workflowText, 'Fixture must remove attest if guard');
  assert.throws(() => assertReleaseWorkflowGuards(unguarded), /Job 'attest' must enforce tag-push guard/);
});

test('workflow guard rejects write permissions on dry-run validation jobs', () => {
  const workflowText = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
  const escalated = workflowText.replace(
    '  release-gate:\n    name: Offline release gate\n    runs-on: ubuntu-latest\n    timeout-minutes: 20\n    permissions:\n      contents: read\n',
    '  release-gate:\n    name: Offline release gate\n    runs-on: ubuntu-latest\n    timeout-minutes: 20\n    permissions:\n      contents: read\n      attestations: write\n',
  );
  assert.notEqual(escalated, workflowText, 'Fixture must add write permission to release-gate');
  assert.throws(() => assertReleaseWorkflowGuards(escalated), /Job 'release-gate' must remain strictly read-only/);
});
