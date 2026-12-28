import os from 'node:os';
import process from 'node:process';

export const REPORT_VERSION = 1;
export const STAGE_STATUSES = Object.freeze(['PASS', 'FAIL', 'SKIP', 'MANUAL_PENDING', 'ENV_INVALIDATED']);

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    out = out.split(secret).join('<redacted>');
  }
  return out;
}

export function sanitizeText(text, { secrets = [], home = os.homedir() } = {}) {
  let out = redactSecrets(text, secrets);
  if (typeof home === 'string' && home.length > 1) {
    out = out
      .split(home + '/')
      .join('~/')
      .split(home)
      .join('~');
  }
  return out;
}

export function sanitizeValue(value, options = {}) {
  if (typeof value === 'string') return sanitizeText(value, options);
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, options));
  if (value && typeof value === 'object') {
    const next = {};
    for (const [key, entry] of Object.entries(value)) {
      next[key] = sanitizeValue(entry, options);
    }
    return next;
  }
  return value;
}

export function createStage({
  id,
  title,
  status = 'PASS',
  code = null,
  durationMs = 0,
  checks = [],
  failures = [],
  blockedAccesses = 0,
}) {
  const blocked = Number(blockedAccesses);
  return {
    id,
    title,
    status,
    code,
    duration_ms: Math.max(0, Math.round(durationMs)),
    ...(Number.isFinite(blocked) && blocked > 0 ? { blockedAccesses: blocked } : {}),
    checks: checks.map((check) => ({
      name: check.name,
      status: check.status ?? 'PASS',
      detail: check.detail ?? '',
    })),
    failures: failures.map((failure) => ({
      code: failure.code,
      stage: failure.stage ?? id,
      message: failure.message ?? '',
      ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
    })),
  };
}

export function createReport({
  version = null,
  headSha = null,
  mode = { codex: 'auto', keep: false },
  startedAt = new Date().toISOString(),
} = {}) {
  return {
    report_version: REPORT_VERSION,
    ok: true,
    version,
    head_sha: headSha,
    mode: { codex: mode.codex ?? 'auto', keep: Boolean(mode.keep) },
    started_at: startedAt,
    finished_at: null,
    stages: [],
    host_pollution: {
      before_digest: null,
      after_digest: null,
      mutated_roots: [],
      blocked_accesses: 0,
      invalidation: 'none',
      quiescent_prerequisite_met: true,
    },
    failures: [],
  };
}

export function finalizeReport(
  report,
  {
    stages = report.stages,
    failures = [],
    hostPollution = report.host_pollution,
    finishedAt = new Date().toISOString(),
    options = {},
  } = {},
) {
  const cleanStages = stages.map((stage) => sanitizeValue(stage, options));
  const stageFailures = cleanStages.flatMap((stage) => stage.failures ?? []);
  const allFailures = [...failures, ...stageFailures].map((failure) => sanitizeValue(failure, options));
  const cleanHost = sanitizeValue(hostPollution, options);
  const hasFailure =
    allFailures.length > 0 ||
    cleanStages.some((stage) => stage.status === 'FAIL' || stage.status === 'ENV_INVALIDATED') ||
    cleanHost.invalidation !== 'none';
  return {
    report_version: REPORT_VERSION,
    ok: !hasFailure,
    version: report.version,
    head_sha: report.head_sha,
    mode: report.mode,
    started_at: report.started_at,
    finished_at: finishedAt,
    stages: cleanStages,
    host_pollution: {
      before_digest: cleanHost.before_digest ?? null,
      after_digest: cleanHost.after_digest ?? null,
      mutated_roots: Array.isArray(cleanHost.mutated_roots) ? cleanHost.mutated_roots : [],
      blocked_accesses: Number(cleanHost.blocked_accesses ?? 0),
      invalidation: cleanHost.invalidation ?? 'none',
      quiescent_prerequisite_met: cleanHost.quiescent_prerequisite_met !== false,
      ...(cleanHost.sandbox_leaks !== undefined ? { sandbox_leaks: cleanHost.sandbox_leaks } : {}),
      ...(cleanHost.keep_paths !== undefined ? { keep_paths: cleanHost.keep_paths } : {}),
    },
    failures: allFailures,
  };
}

export function printReport(report, { json = false, stdout = process.stdout } = {}) {
  if (json) {
    stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  const lines = [];
  lines.push(`release-gate report v${report.report_version}: ${report.ok ? 'OK' : 'FAILED'}`);
  lines.push(`version: ${report.version ?? 'unknown'}  head: ${report.head_sha ?? 'unknown'}`);
  for (const stage of report.stages) {
    lines.push(`[${stage.status}] ${stage.id} — ${stage.title}${stage.code ? ` (${stage.code})` : ''}`);
    for (const check of stage.checks) {
      lines.push(`  - ${check.name}: ${check.status}${check.detail ? ` — ${check.detail}` : ''}`);
    }
    for (const failure of stage.failures) {
      lines.push(`  ! ${failure.code}: ${failure.message}`);
      if (typeof failure.detail === 'string' && failure.detail.trim().length > 0) {
        for (const detailLine of failure.detail.split(/\r?\n/)) {
          lines.push(`    ${detailLine}`);
        }
      }
    }
  }
  lines.push(
    `host_pollution: before=${report.host_pollution.before_digest ?? 'n/a'} after=${report.host_pollution.after_digest ?? 'n/a'} invalidation=${report.host_pollution.invalidation} blocked=${report.host_pollution.blocked_accesses}`,
  );
  stdout.write(`${lines.join('\n')}\n`);
}
