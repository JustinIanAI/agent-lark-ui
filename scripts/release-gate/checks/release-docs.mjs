import fs from 'node:fs';
import path from 'node:path';

import { runCommand, redact } from '../lib/exec.mjs';
import { createSandbox, sandboxEnv, assertIsolatedEnv, readHostAccessLog } from '../lib/sandbox.mjs';

const RELEASE_NOTES_HEADINGS_V100 = [
  '## Release summary',
  '## C1–C10 evidence matrix',
  '## Dual-TZ test results',
  '## Tarball manifest',
  '## Upgrade notes from v0.9.2',
  '## Verification',
];

const RELEASE_NOTES_HEADINGS_V110 = [
  '## Release summary',
  '## Evidence matrix',
  '## Dual-TZ test results',
  '## Tarball manifest',
  '## Upgrade notes from v1.0.0',
  '## Verification',
];

// Release-docs checks remain strict per released contract: historical
// v1.0.0 assertions are kept exactly and v1.1.0 gets its own declared
// provenance/section contract instead of relaxing or skipping the gate.
const RELEASE_CONTRACTS = {
  '1.0.0': {
    notesHeadings: RELEASE_NOTES_HEADINGS_V100,
    upgradeHeading: '## Upgrade notes from v0.9.2',
    provenanceChecks: [
      ['Base commit 478f2139', /Base commit:[^\n]*478f21394078b4e7cf856a59b7ea1777e9f811ef/],
      ['v0.9.2', /v0\.9\.2/],
      ['v0.9.2 tag ec6efb7c', /ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead/],
      ['contract baseline 2453be2e', /2453be2e38435d1611daec7ff0c84590404a71ae/],
    ],
    matrix: { kind: 'C1-C10', count: 10 },
  },
  '1.1.0': {
    notesHeadings: RELEASE_NOTES_HEADINGS_V110,
    upgradeHeading: '## Upgrade notes from v1.0.0',
    provenanceChecks: [
      ['Base commit ca42b10c', /Base commit:[^\n]*ca42b10c2477cd6148187adc920639ce1b512915/],
      ['v1.0.0', /v1\.0\.0/],
      ['PR #54 base', /PR #54/],
    ],
    matrix: { kind: 'V11-T1..T6', count: 6 },
  },
};

const RELEASE_PROCESS_HEADINGS_V100 = [
  '## Release gate stages',
  '## Exact-HEAD release sequence',
  '## npm publish pre-flight checklist',
  '## Post-publish verification',
  '## Rollback and deprecation protocol',
  '## Human Gate 2 approval record',
  '## Scope boundary (Wave 3.6 deferred)',
];

const RELEASE_PROCESS_HEADINGS_V110 = [
  '## Release gate stages',
  '## Exact-HEAD release sequence',
  '## npm publish pre-flight checklist',
  '## Post-publish verification',
  '## Rollback and deprecation protocol',
  '## Human Gate 2 approval record',
  '## Scope boundary (Wave 3.6 shipped; S1/S3 deferred)',
];

function releaseProcessContract(version) {
  if (version !== '1.0.0') {
    return {
      headings: RELEASE_PROCESS_HEADINGS_V110,
      scopeHeading: '## Scope boundary (Wave 3.6 shipped; S1/S3 deferred)',
      scopeKind: 'shipped',
    };
  }
  return {
    headings: RELEASE_PROCESS_HEADINGS_V100,
    scopeHeading: '## Scope boundary (Wave 3.6 deferred)',
    scopeKind: 'deferred',
  };
}

const PENDING_MARKER = '<!-- W4-T12:PENDING -->';
const USER_DOCS = ['README.md', 'docs/QUICKSTART.md', 'docs/INTEGRATIONS.md', 'docs/AGENT-ONBOARDING.md'];
const WAVE36_RE = /INB-00[123]|Message Recall|Message Append|Priority Interrupt/i;
const SANITIZATION_PATTERNS = [
  {
    name: 'secret_assignment',
    re: /\b(?:LARK_APP_SECRET|FEISHU_APP_SECRET)\s*=\s*["']?(?!<|\.\.\.|your|[A-Z_]+=)[A-Za-z0-9._-]{8,}/,
  },
  { name: 'sentinel_secret', re: /secret-sentinel/i },
  { name: 'bearer_token', re: /Bearer\s+[A-Za-z0-9._-]{8,}/ },
  { name: 'live_app_id', re: /\bcli_[0-9a-f]{12,}/i },
  { name: 'live_chat_id', re: /\boc_[0-9a-f]{12,}/i },
  { name: 'live_user_id', re: /\bou_[0-9a-f]{12,}/i },
  { name: 'live_message_id', re: /\bom_[0-9a-f]{12,}/i },
  { name: 'webhook_url', re: /https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\// },
  { name: 'host_home_path', re: /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|\/root\/|[A-Za-z]:\\Users\\)/ },
];

function sanitizeFindings(text) {
  const hits = [];
  for (const { name, re } of SANITIZATION_PATTERNS) {
    if (re.test(text)) hits.push(name);
  }
  return hits;
}

function sectionBetween(text, heading, headings) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) return null;
  const body = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ') && headings.includes(lines[index].trim())) break;
    body.push(lines[index]);
  }
  return body.join('\n');
}

function headingIndex(text, heading) {
  return text.split(/\r?\n/).findIndex((line) => line.trim() === heading);
}

async function dryRunPack(repoRoot, { protectedRoots = [], keep = false } = {}) {
  const sandbox = createSandbox({ prefix: 'agent-lark-ui-gate-docs-', keep });
  let blockedAccesses = 0;
  try {
    const env = sandboxEnv(sandbox, { network: false, protectedRoots });
    assertIsolatedEnv(env, { sandbox, protectedRoots });
    const res = await runCommand({
      command: 'npm',
      args: ['pack', '--dry-run', '--json'],
      cwd: repoRoot,
      env,
      timeoutMs: 60000,
    });
    if (res.code !== 0) {
      blockedAccesses = readHostAccessLog(sandbox).length;
      return { ok: false, error: redact(res.stderr.trim() || res.stdout.trim()), blockedAccesses };
    }
    const parsed = JSON.parse(res.stdout);
    const files = Array.isArray(parsed?.[0]?.files)
      ? parsed[0].files.map((entry) => (typeof entry === 'string' ? entry : entry.path))
      : [];
    blockedAccesses = readHostAccessLog(sandbox).length;
    return { ok: true, files, entry: parsed?.[0] ?? null, blockedAccesses };
  } catch (error) {
    blockedAccesses = readHostAccessLog(sandbox).length;
    return { ok: false, error: redact(String(error?.message ?? error)), blockedAccesses };
  } finally {
    blockedAccesses = readHostAccessLog(sandbox).length;
    if (!keep) sandbox.cleanup();
  }
}

export async function runReleaseDocs({ repoRoot = undefined, final = false, keep = false, protectedRoots = [] } = {}) {
  const checks = [];
  const failures = [];
  const addCheck = (name, ok, detail = '', code = 'RELEASE_NOTES_SECTION_MISSING') => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
    if (!ok) failures.push({ code, stage: 'release-docs', message: detail });
  };
  let version = '1.0.0';
  let blockedAccesses = 0;
  try {
    version = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  } catch {}

  // CHANGELOG Why -> What
  try {
    const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
    const text = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '';
    const lines = text.split(/\r?\n/);
    const unreleased = lines.findIndex((line) => line.trim() === '## Unreleased');
    let nextVersionIndex = -1;
    let heading = null;
    for (let index = unreleased + 1; unreleased !== -1 && index < lines.length; index += 1) {
      if (/^## \[/.test(lines[index])) {
        nextVersionIndex = index;
        heading = lines[index].trim();
        break;
      }
    }
    const expectedHeading = new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\] - \\d{4}-\\d{2}-\\d{2}$`);
    const headingOk = unreleased !== -1 && nextVersionIndex !== -1 && expectedHeading.test(heading ?? '');
    addCheck(
      'changelog_version_heading',
      headingOk,
      headingOk
        ? `${heading} directly under Unreleased`
        : `missing topmost [${version}] heading directly under ## Unreleased`,
      'CHANGELOG_WHY_MISSING',
    );
    let section = '';
    if (nextVersionIndex !== -1) {
      for (let index = nextVersionIndex + 1; index < lines.length; index += 1) {
        if (/^## \[/.test(lines[index])) break;
        section += `${lines[index]}\n`;
      }
    }
    const whyOk =
      /Why|主要目的|目的（Why）/.test(section) &&
      section.split(/\r?\n/).some((line) => /Why|本次发版的主要目的/.test(line) && line.trim().length > 8);
    addCheck(
      'changelog_why',
      whyOk,
      whyOk ? 'Why paragraph present' : `Why paragraph missing from [${version}]`,
      'CHANGELOG_WHY_MISSING',
    );
    const whatOk =
      /What|修改了什么/.test(section) &&
      /^\s*[-*]\s+\S/m.test(section) &&
      !/\|\s*---\s*\|/.test(section) &&
      !/TZ=(?:UTC|Asia\/Shanghai)/.test(section);
    addCheck(
      'changelog_what',
      whatOk,
      whatOk
        ? 'What summary present without detailed verification logs'
        : 'What summary missing or detailed logs embedded in CHANGELOG',
      'CHANGELOG_WHAT_MISSING',
    );
  } catch (error) {
    addCheck('changelog', false, redact(String(error?.message ?? error)), 'CHANGELOG_WHY_MISSING');
  }

  // Release notes
  const contract = RELEASE_CONTRACTS[version] ?? {
    notesHeadings: RELEASE_NOTES_HEADINGS_V100,
    upgradeHeading: '## Upgrade notes from v0.9.2',
    provenanceChecks: [],
    matrix: null,
  };
  const notesRel = `docs/releases/v${version}.md`;
  const notesPath = path.join(repoRoot, notesRel);
  const notesText = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : '';
  const notesLines = notesText.split(/\r?\n/);
  {
    const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const titleOk = notesLines.some((line) => new RegExp(`^#\\s+.*v${escapedVersion}(?:\\s|$)`).test(line.trim()));
    const dateOk = /^Release date:\s*\d{4}-\d{2}-\d{2}\s*$/m.test(notesText);
    const provenanceOk = contract.provenanceChecks.every(([, pattern]) => pattern.test(notesText));
    addCheck(
      'release_notes_header',
      fs.existsSync(notesPath) && titleOk && dateOk && provenanceOk,
      fs.existsSync(notesPath)
        ? titleOk && dateOk && provenanceOk
          ? 'title, release date, base commit provenance present'
          : `title=${titleOk} date=${dateOk} provenance=${provenanceOk}`
        : `${notesRel} missing`,
      'RELEASE_NOTES_SECTION_MISSING',
    );
    const missingHeadings = contract.notesHeadings.filter((heading) => headingIndex(notesText, heading) === -1);
    const orderOk =
      missingHeadings.length === 0 &&
      contract.notesHeadings.every(
        (heading, index) =>
          index === 0 || headingIndex(notesText, heading) > headingIndex(notesText, contract.notesHeadings[index - 1]),
      );
    addCheck(
      'release_notes_sections',
      missingHeadings.length === 0 && orderOk,
      missingHeadings.length === 0 && orderOk
        ? 'all required headings present in order'
        : `missing: ${missingHeadings.join(', ') || '(order)'}`,
      'RELEASE_NOTES_SECTION_MISSING',
    );
    const matrixOk = (() => {
      if (!contract.matrix) return { ok: false, detail: `no matrix contract for ${version}` };
      if (contract.matrix.kind === 'C1-C10') {
        const rows = new Map();
        for (const line of notesLines) {
          const match = /^\|\s*(C(?:10|[1-9]))\s*\|([^|]*)\|([^|]*)\|/.exec(line);
          if (match) rows.set(match[1], match[3].trim());
        }
        if (rows.size !== 10) return { ok: false, detail: `found ${rows.size}/10 matrix rows` };
        const statuses = {};
        for (const id of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'C10']) {
          const cell = (rows.get(id) ?? '').trim();
          if (cell.includes('W4-T12:PENDING')) {
            if (final) return { ok: false, detail: `row ${id} still pending` };
            continue;
          }
          const raw = cell.replace(/<!--.*?-->/g, '').trim();
          statuses[id] = raw;
          if (raw === '') return { ok: false, detail: `row ${id} has empty status` };
          if (!/^(PASS|SKIP|MANUAL_PENDING|PENDING)$/.test(raw))
            return { ok: false, detail: `row ${id} has invalid status ${raw}` };
          if (final && id !== 'C9' && raw !== 'PASS')
            return { ok: false, detail: `row ${id} is ${raw}, expected PASS` };
          if (final && id === 'C9' && !['PASS', 'MANUAL_PENDING', 'PENDING'].includes(raw))
            return { ok: false, detail: `row C9 is ${raw}` };
        }
        return { ok: true, detail: '10 matrix rows C1-C10 with statuses' };
      }
      if (contract.matrix.kind === 'V11-T1..T6') {
        const rows = new Map();
        for (const line of notesLines) {
          const match = /^\|\s*(V11-T[1-6])\s*\|([^|]*)\|([^|]*)\|/.exec(line);
          if (match) rows.set(match[1], match[3].trim());
        }
        if (rows.size !== 6) return { ok: false, detail: `found ${rows.size}/6 matrix rows` };
        for (const id of ['V11-T1', 'V11-T2', 'V11-T3', 'V11-T4', 'V11-T5', 'V11-T6']) {
          const cell = (rows.get(id) ?? '').trim();
          if (cell.includes('W4-T12:PENDING')) {
            if (final) return { ok: false, detail: `row ${id} still pending` };
            continue;
          }
          const raw = cell.replace(/<!--.*?-->/g, '').trim();
          if (raw === '') return { ok: false, detail: `row ${id} has empty status` };
          if (!/^(PASS|SKIP|MANUAL_PENDING|PENDING)$/.test(raw))
            return { ok: false, detail: `row ${id} has invalid status ${raw}` };
          if (final && raw !== 'PASS') return { ok: false, detail: `row ${id} is ${raw}, expected PASS` };
        }
        return { ok: true, detail: '6 matrix rows V11-T1..V11-T6 with statuses' };
      }
      return { ok: false, detail: `unknown matrix contract ${contract.matrix.kind}` };
    })();
    addCheck('release_notes_matrix', matrixOk.ok, matrixOk.detail, 'RELEASE_NOTES_SECTION_MISSING');

    const upgrade = sectionBetween(notesText, contract.upgradeHeading, contract.notesHeadings);
    const upgradeOk = upgrade !== null && /^\s*1\.\s+\S/m.test(upgrade) && /^\s*2\.\s+\S/m.test(upgrade);
    addCheck(
      'upgrade_notes',
      upgradeOk,
      upgradeOk ? 'numbered upgrade steps present' : 'numbered upgrade steps missing',
      'RELEASE_NOTES_SECTION_MISSING',
    );

    const verification = sectionBetween(notesText, '## Verification', contract.notesHeadings);
    const noSecretsNote = /no-secrets note/i.test(notesText);
    addCheck(
      'verification_and_no_secrets_note',
      verification !== null && verification.trim().length > 0 && noSecretsNote,
      verification !== null && verification.trim().length > 0 && noSecretsNote
        ? 'verification list and no-secrets note present'
        : 'verification section or no-secrets note missing',
      'RELEASE_NOTES_SECTION_MISSING',
    );

    const hasC9Markers =
      notesText.includes('<!-- C9-SIGNOFF:START -->') && notesText.includes('<!-- C9-SIGNOFF:END -->');
    addCheck(
      'c9_signoff_markers',
      hasC9Markers,
      hasC9Markers ? 'C9 sign-off markers present' : 'C9 sign-off markers missing',
      'RELEASE_NOTES_SECTION_MISSING',
    );

    const pendingMarkers = notesText.split(PENDING_MARKER).length - 1;
    addCheck(
      'release_notes_pending_markers',
      !final || pendingMarkers === 0,
      pendingMarkers === 0
        ? 'zero W4-T12 pending markers'
        : `${pendingMarkers} W4-T12 pending marker(s)${final ? '' : ' (allowed before final)'}`,
      'RELEASE_NOTES_SECTION_MISSING',
    );

    if (final) {
      const dualTz = sectionBetween(notesText, '## Dual-TZ test results', contract.notesHeadings) ?? '';
      const dualOk =
        dualTz.includes('TZ=UTC') &&
        dualTz.includes('TZ=Asia/Shanghai') &&
        /\d+\s*(?:\/\s*\d+)?\s*(?:pass|通过)/i.test(dualTz);
      addCheck(
        'dual_tz_measured',
        dualOk,
        dualOk ? 'dual-TZ counts present' : 'dual-TZ sections lack measured counts',
        'RELEASE_NOTES_SECTION_MISSING',
      );
      const manifest = sectionBetween(notesText, '## Tarball manifest', contract.notesHeadings) ?? '';
      const manifestOk =
        manifest.includes(`agent-lark-ui-${version}.tgz`) &&
        /[0-9a-f]{64}/i.test(manifest) &&
        /integrity/i.test(manifest) &&
        /sha512-/i.test(manifest) &&
        /packed/i.test(manifest) &&
        /unpacked/i.test(manifest);
      addCheck(
        'tarball_manifest_measured',
        manifestOk,
        manifestOk ? 'tarball metadata recorded' : 'tarball manifest lacks filename/SHA-256/integrity/sizes',
        'RELEASE_NOTES_SECTION_MISSING',
      );
    }
  }

  // Release process doc
  {
    const processContract = releaseProcessContract(version);
    const processPath = path.join(repoRoot, 'docs', 'release-process.md');
    const processText = fs.existsSync(processPath) ? fs.readFileSync(processPath, 'utf8') : '';
    const missingHeadings = processContract.headings.filter((heading) => headingIndex(processText, heading) === -1);
    addCheck(
      'release_process_sections',
      fs.existsSync(processPath) && missingHeadings.length === 0,
      fs.existsSync(processPath)
        ? missingHeadings.length === 0
          ? 'all required release-process headings present'
          : `missing: ${missingHeadings.join(', ')}`
        : 'docs/release-process.md missing',
      'RELEASE_PROCESS_SECTION_MISSING',
    );
    const processFlat = processText.replace(/\s+/g, ' ');
    const preflightOk =
      processFlat.includes('npm view agent-lark-ui version') &&
      processFlat.includes('npm whoami') &&
      /2FA|OTP/.test(processText) &&
      processFlat.includes('--access public') &&
      processFlat.includes('npm publish --dry-run --access public') &&
      processFlat.includes('npm pack --json --pack-destination') &&
      processFlat.includes('shasum -a 256') &&
      processFlat.includes('dist.integrity') &&
      processFlat.includes('dist.shasum') &&
      processFlat.includes(`npm deprecate agent-lark-ui@${version}`) &&
      processFlat.includes(`docs/releases/v${version}.md`) &&
      processFlat.includes(`agent-lark-ui-${version}.tgz`) &&
      processFlat.includes(`agent-lark-ui@${version}`);
    addCheck(
      'release_process_preflight_rollback',
      preflightOk,
      preflightOk
        ? 'pre-flight, post-publish, and rollback tokens present'
        : 'required pre-flight/post-publish/rollback content missing',
      'RELEASE_PROCESS_SECTION_MISSING',
    );
    const scope = sectionBetween(processText, processContract.scopeHeading, processContract.headings) ?? '';
    if (processContract.scopeKind === 'deferred') {
      const scopeOk =
        /deferred/i.test(scope) && /INB-001/.test(scope) && /INB-002/.test(scope) && /INB-003/.test(scope);
      addCheck(
        'release_process_wave36_deferral',
        scopeOk,
        scopeOk ? 'Wave 3.6 deferral recorded' : 'Wave 3.6 deferral statement incomplete',
        'RELEASE_PROCESS_SECTION_MISSING',
      );
    } else {
      const shippedOk =
        /\bships\b|\bshipped\b/i.test(scope) &&
        /deferred/i.test(scope) &&
        /v1\.1\.0/.test(scope) &&
        /v1\.0\.0/.test(scope) &&
        /S1/.test(scope) &&
        /S3/.test(scope) &&
        /INB-001/.test(scope) &&
        /INB-002/.test(scope) &&
        /INB-003/.test(scope);
      addCheck(
        'release_process_wave36_scope',
        shippedOk,
        shippedOk
          ? 'v1.1.0 Wave 3.6 shipped scope and S1/S3 deferral recorded; v1.0.0 history retained'
          : 'release-process Wave 3.6 shipped/deferred scope statement incomplete for current version',
        'RELEASE_PROCESS_SECTION_MISSING',
      );
    }

    const packResult = await dryRunPack(repoRoot, { protectedRoots, keep });
    blockedAccesses = Number(packResult?.blockedAccesses ?? 0);
    const packedEntry = packResult.ok && packResult.files.some((file) => file === 'docs/release-process.md');
    addCheck(
      'release_process_packed',
      packedEntry,
      packedEntry
        ? 'docs/release-process.md included in pack manifest'
        : `pack manifest missing entry (packOk=${packResult.ok}${packResult.error ? `: ${packResult.error}` : ''})`,
      'RELEASE_PROCESS_SECTION_MISSING',
    );
  }

  // Sanitization scan
  {
    const notesText = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : '';
    const processPath = path.join(repoRoot, 'docs', 'release-process.md');
    const processText = fs.existsSync(processPath) ? fs.readFileSync(processPath, 'utf8') : '';
    const notesHits = sanitizeFindings(notesText);
    const processHits = sanitizeFindings(processText);
    const clean = notesHits.length === 0 && processHits.length === 0;
    addCheck(
      'sanitization',
      clean,
      clean
        ? 'release notes and release process contain no secret/token/live-id/host-path patterns'
        : `forbidden patterns: ${[...notesHits.map((h) => `notes:${h}`), ...processHits.map((h) => `process:${h}`)].join(', ')}`,
      'RELEASE_NOTES_SANITIZATION_FAILED',
    );
  }

  // Wave 3.6 scope: v1.0.0 must not claim deferred features; v1.1.0 ships
  // Wave 3.6 and must positively document the shipped scope + research-only
  // onboarding boundary in its current release notes.
  if (version === '1.0.0') {
    const offenders = [];
    for (const rel of USER_DOCS) {
      const full = path.join(repoRoot, rel);
      if (!fs.existsSync(full)) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (WAVE36_RE.test(text)) offenders.push(rel);
    }
    addCheck(
      'wave36_not_claimed',
      offenders.length === 0,
      offenders.length === 0 ? 'user docs do not claim Wave 3.6 features' : `claimed in: ${offenders.join(', ')}`,
      'WAVE36_CLAIMED_SHIPPED',
    );
  } else {
    const shippedOk =
      /INB-001/.test(notesText) &&
      /INB-002/.test(notesText) &&
      /INB-003/.test(notesText) &&
      /research-only/i.test(notesText) &&
      /recall/i.test(notesText) &&
      /append_of/.test(notesText) &&
      /delivery_intent/.test(notesText);
    addCheck(
      'wave36_documented',
      shippedOk,
      shippedOk
        ? 'v1.1.0 release notes document shipped Wave 3.6 scope and research-only onboarding boundary'
        : 'v1.1.0 release notes do not document shipped Wave 3.6 scope/research-only onboarding boundary',
      'WAVE36_DOCUMENTATION_MISSING',
    );
  }

  return {
    blockedAccesses,
    id: 'release-docs',
    title: 'release documentation and scope checks',
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    code: failures.length === 0 ? null : failures[0].code,
    checks,
    failures,
  };
}
