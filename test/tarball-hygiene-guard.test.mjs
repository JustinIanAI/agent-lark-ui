import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { RULES, runGuard } from '../scripts/tarball-hygiene-guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_PATH = fileURLToPath(new URL('../scripts/tarball-hygiene-guard.mjs', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;

let fixtureRoot;
let basePack;

const PACK_PATHS = [
  '.env.example',
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'bin/agent-lark-bridge.mjs',
  'bin/agent-lark-image.mjs',
  'bin/agent-lark-mcp.mjs',
  'bin/agent-lark-reply.mjs',
  'bin/agent-lark-send.mjs',
  'bin/agent-lark-table.mjs',
  'bin/agent-lark-ui.mjs',
  'docs/AGENT-ONBOARDING.md',
  'docs/INTEGRATIONS.md',
  'docs/QUICKSTART.md',
  'docs/card-previews.md',
  'docs/permissions/feishu-full-bridge.json',
  'docs/permissions/feishu-minimal-send.json',
  'docs/protocol.md',
  'docs/release-process.md',
  'docs/releases/v0.6.0.md',
  'docs/releases/v0.6.1.md',
  'docs/releases/v0.7.0.md',
  'docs/releases/v0.7.1.md',
  'docs/releases/v0.8.0.md',
  'docs/releases/v0.9.0.md',
  'docs/releases/v0.9.1.md',
  'examples/action-trigger-request.json',
  'examples/approval-request.json',
  'examples/contract-change-request.json',
  'examples/execution-blocked-request.json',
  'examples/info-request-request.json',
  'examples/long-options-row-split.json',
  'examples/pr-review-request.json',
  'examples/release-approval-request.json',
  'examples/reply-card2-markdown.md',
  'examples/resource-coordination-request.json',
  'examples/risk-authorization-request.json',
  'examples/select-dropdown-request.json',
  'examples/single-choice-request.json',
  'examples/table-long-comparison.json',
  'examples/table-native-metrics.json',
  'examples/table-wide-matrix.json',
  'examples/tech-decision-request.json',
  'package.json',
  'skills/agent-lark-ui/SKILL.md',
  'skills/agent-lark-ui/references/blocks-schema.json',
  'skills/agent-lark-ui/references/contract-change.json',
  'skills/agent-lark-ui/references/execution-blocked.json',
  'skills/agent-lark-ui/references/info-request.json',
  'skills/agent-lark-ui/references/pr-review.json',
  'skills/agent-lark-ui/references/release-approval.json',
  'skills/agent-lark-ui/references/resource-coordination.json',
  'skills/agent-lark-ui/references/risk-authorization.json',
  'skills/agent-lark-ui/references/tech-decision.json',
  'src/adapters/orca-inbound.mjs',
  'src/adapters/webhook.mjs',
  'src/audit-metrics.mjs',
  'src/audit/metrics.mjs',
  'src/audit/policy.mjs',
  'src/audit/reconcile.mjs',
  'src/audit/rotation.mjs',
  'src/audit/storage.mjs',
  'src/blocks.mjs',
  'src/bridge-cli.mjs',
  'src/bridge.mjs',
  'src/card-budget.mjs',
  'src/channels/feishu.mjs',
  'src/channels/index.mjs',
  'src/cli-doctor.mjs',
  'src/cli-inbox.mjs',
  'src/cli-init.mjs',
  'src/cli-meta.mjs',
  'src/cli-setup.mjs',
  'src/cli.mjs',
  'src/config.mjs',
  'src/context-hint.mjs',
  'src/decision-send.mjs',
  'src/dedupe.mjs',
  'src/error-redact.mjs',
  'src/feed-dedup.mjs',
  'src/hitl-callback.mjs',
  'src/hitl-card.mjs',
  'src/hitl-protocol.mjs',
  'src/hitl-store.mjs',
  'src/hitl-store/generations.mjs',
  'src/hitl-store/leases.mjs',
  'src/hitl-store/maintenance.mjs',
  'src/hitl-store/policy.mjs',
  'src/hitl-store/receipts.mjs',
  'src/hitl-store/storage-async.mjs',
  'src/hitl-store/storage.mjs',
  'src/hitl-store/store.mjs',
  'src/hitl-store/supersession.mjs',
  'src/im-capability.mjs',
  'src/image-send.mjs',
  'src/inbound-inbox.mjs',
  'src/inbound-inbox/ack.mjs',
  'src/inbound-inbox/batching.mjs',
  'src/inbound-inbox/enrichment.mjs',
  'src/inbound-inbox/inbox.mjs',
  'src/inbound-inbox/lifecycle.mjs',
  'src/inbound-inbox/maintenance.mjs',
  'src/inbound-inbox/policy.mjs',
  'src/inbound-inbox/recall.mjs',
  'src/inbound-inbox/storage.mjs',
  'src/inbox-consumer.mjs',
  'src/index.mjs',
  'src/l4-pipeline.mjs',
  'src/logger.mjs',
  'src/markdown-normalize.mjs',
  'src/mcp-cli.mjs',
  'src/mcp-server.mjs',
  'src/mcp-wait.mjs',
  'src/media.mjs',
  'src/merge-forward.mjs',
  'src/messages.mjs',
  'src/outbox-store.mjs',
  'src/outbox-worker.mjs',
  'src/reactions.mjs',
  'src/reply.mjs',
  'src/sdk.mjs',
  'src/table-card.mjs',
  'src/table-send.mjs',
  'src/templates/contract-change.mjs',
  'src/templates/example-safe.mjs',
  'src/templates/execution-blocked.mjs',
  'src/templates/external-loader.mjs',
  'src/templates/external-template.mjs',
  'src/templates/index.mjs',
  'src/templates/info-request.mjs',
  'src/templates/pr-review.mjs',
  'src/templates/release-approval.mjs',
  'src/templates/resource-coordination.mjs',
  'src/templates/risk-authorization.mjs',
  'src/templates/sanitize.mjs',
  'src/templates/strict-json.mjs',
  'src/templates/tech-decision.mjs',
  'src/ui-composer.mjs',
];
PACK_PATHS.push(`docs/releases/v${['0', '9', '2'].join('.')}.md`);

function makeBasePack() {
  return [
    {
      name: 'agent-lark-ui',
      version: VERSION,
      filename: `agent-lark-ui-${VERSION}.tgz`,
      size: 605210,
      unpackedSize: 2495686,
      entryCount: PACK_PATHS.length,
      shasum: 'f900f9e38eea154614e2996fc2df9ec94cfefa60',
      integrity: 'sha512-QthSdWnWWf/+2I7yo/3hVQNPHwG8GSTGtZukK+rUm5ofiUTEUV+MpftqufdWt8cE793ka2N8aVuANExSRZnAZw==',
      files: PACK_PATHS.map((entryPath) => ({ path: entryPath, size: 1, mode: 420 })),
    },
  ];
}

function copyRepo(destination) {
  fs.cpSync(REPO_ROOT, destination, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(REPO_ROOT, source);
      if (rel === '') return true;
      const first = rel.split(path.sep)[0];
      return first !== 'node_modules' && first !== '.git';
    },
  });
}

function clonePack() {
  return JSON.parse(JSON.stringify(basePack));
}

function withFile(rel, content, fn) {
  const full = path.join(fixtureRoot, rel);
  const original = fs.existsSync(full) ? fs.readFileSync(full) : null;
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return fn();
  } finally {
    if (original === null) fs.rmSync(full, { force: true });
    else fs.writeFileSync(full, original);
  }
}

function withPackage(mutator, fn) {
  const full = path.join(fixtureRoot, 'package.json');
  const original = fs.readFileSync(full, 'utf8');
  try {
    const pkg = JSON.parse(original);
    const next = mutator(pkg) ?? pkg;
    fs.writeFileSync(full, `${JSON.stringify(next, null, 2)}\n`);
    return fn();
  } finally {
    fs.writeFileSync(full, original);
  }
}

function codesFor(result) {
  return result.findings.map((finding) => finding.code);
}

before(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-tarball-guard-'));
  copyRepo(fixtureRoot);
  basePack = makeBasePack();
});

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

test('RULES exposes the 21 stable C1 codes', () => {
  assert.equal(RULES.length, 21);
  for (const code of [
    'MF_PACKAGE_INVALID',
    'MF_FIELD_INVALID',
    'MF_BIN_INVALID',
    'MF_FILES_INVALID',
    'MF_EXPORTS_INVALID',
    'MF_DEPENDENCIES_INVALID',
    'MF_SCRIPTS_INVALID',
    'PACK_COMMAND_FAILED',
    'PACK_MANIFEST_INVALID',
    'PACK_NAME_MISMATCH',
    'PACK_VERSION_MISMATCH',
    'PACK_FILENAME_MISMATCH',
    'PACK_FORBIDDEN_ENTRY',
    'PACK_REQUIRED_MISSING',
    'PACK_EVIDENCE_INCLUDED',
    'PACK_ENTRY_COUNT_MISMATCH',
    'PACK_ASSET_MISSING',
    'TARBALL_SIZE_EXCEEDED',
    'CONTENT_SECRET_FOUND',
    'CONTENT_ENV_EXAMPLE_INVALID',
    'CONTENT_PACKAGE_INVALID',
  ]) {
    assert.ok(RULES.includes(code), `missing rule ${code}`);
  }
});

test('injected valid pack manifest passes and pack is checked', () => {
  const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.deepEqual(result.findings, []);
  assert.equal(result.summary.packChecked, true);
  assert.equal(result.summary.filesChecked, basePack[0].files.length);
  assert.ok(basePack[0].files.some((entry) => entry.path === 'docs/release-process.md'));
});

test('docs/release-process.md is optional only when absent from the working tree', () => {
  const releaseProcess = path.join(fixtureRoot, 'docs', 'release-process.md');
  const backup = fs.readFileSync(releaseProcess);
  const withoutProcess = clonePack();
  withoutProcess[0].files = withoutProcess[0].files.filter((entry) => entry.path !== 'docs/release-process.md');
  withoutProcess[0].entryCount = withoutProcess[0].files.length;
  try {
    fs.rmSync(releaseProcess);
    const validAbsent = runGuard({ root: fixtureRoot, packJson: withoutProcess });
    assert.equal(validAbsent.ok, true, JSON.stringify(validAbsent.findings));
  } finally {
    fs.writeFileSync(releaseProcess, backup);
  }
  const omitted = clonePack();
  omitted[0].files = omitted[0].files.filter((entry) => entry.path !== 'docs/release-process.md');
  omitted[0].entryCount = omitted[0].files.length;
  const result = runGuard({ root: fixtureRoot, packJson: omitted });
  assert.ok(codesFor(result).includes('PACK_REQUIRED_MISSING'));
});

test('metadata manifest rules fail closed with stable MF_* codes', () => {
  const cases = [
    [
      'MF_FIELD_INVALID',
      (pkg) => {
        pkg.version = 'not-semver';
      },
    ],
    [
      'MF_BIN_INVALID',
      (pkg) => {
        delete pkg.bin['agent-lark-send'];
      },
    ],
    [
      'MF_FILES_INVALID',
      (pkg) => {
        pkg.files = ['src', 'bin'];
      },
    ],
    [
      'MF_EXPORTS_INVALID',
      (pkg) => {
        pkg.exports = { '.': './src/index.mjs' };
      },
    ],
    [
      'MF_DEPENDENCIES_INVALID',
      (pkg) => {
        pkg.devDependencies = { ...pkg.devDependencies, eslint: '^9.0.0' };
      },
    ],
    [
      'MF_DEPENDENCIES_INVALID',
      (pkg) => {
        delete pkg.devDependencies.typescript;
      },
    ],
    [
      'MF_DEPENDENCIES_INVALID',
      (pkg) => {
        pkg.devDependencies = { ...pkg.devDependencies, typescript: '^5.9.3' };
      },
    ],
    [
      'MF_SCRIPTS_INVALID',
      (pkg) => {
        delete pkg.scripts['check:version'];
      },
    ],
    [
      'MF_SCRIPTS_INVALID',
      (pkg) => {
        delete pkg.scripts.prepare;
      },
    ],
    [
      'MF_SCRIPTS_INVALID',
      (pkg) => {
        pkg.scripts.prepare = 'husky';
      },
    ],
  ];
  for (const [code, mutator] of cases) {
    withPackage(mutator, () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes(code), `${code} not reported: ${JSON.stringify(codesFor(result))}`);
    });
  }
  const pkgPath = path.join(fixtureRoot, 'package.json');
  const original = fs.readFileSync(pkgPath, 'utf8');
  try {
    fs.writeFileSync(pkgPath, '{ invalid json');
    const invalid = runGuard({ root: fixtureRoot, packJson: clonePack() });
    assert.ok(codesFor(invalid).includes('MF_PACKAGE_INVALID'));
    assert.ok(codesFor(invalid).includes('CONTENT_PACKAGE_INVALID'));
  } finally {
    fs.writeFileSync(pkgPath, original);
  }
});

test('pack manifest rules fail closed with stable PACK_*/TARBALL_* codes', () => {
  const variants = [];
  variants.push(['PACK_MANIFEST_INVALID', () => []]);
  variants.push([
    'PACK_NAME_MISMATCH',
    () => {
      const pack = clonePack();
      pack[0].name = 'wrong-name';
      return pack;
    },
  ]);
  variants.push([
    'PACK_VERSION_MISMATCH',
    () => {
      const pack = clonePack();
      pack[0].version = '9.9.9';
      return pack;
    },
  ]);
  variants.push([
    'PACK_FILENAME_MISMATCH',
    () => {
      const pack = clonePack();
      pack[0].filename = 'wrong.tgz';
      return pack;
    },
  ]);
  variants.push([
    'PACK_FORBIDDEN_ENTRY',
    () => {
      const pack = clonePack();
      pack[0].files.push({ path: 'test/evil.test.mjs', size: 1, mode: 420 });
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'PACK_FORBIDDEN_ENTRY',
    () => {
      const pack = clonePack();
      pack[0].files.push({ path: '.githooks/pre-commit', size: 1, mode: 493 });
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'PACK_FORBIDDEN_ENTRY',
    () => {
      const pack = clonePack();
      pack[0].files.push({ path: 'scripts/install-git-hooks.mjs', size: 1, mode: 493 });
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'PACK_REQUIRED_MISSING',
    () => {
      const pack = clonePack();
      pack[0].files = pack[0].files.filter((entry) => entry.path !== 'README.md');
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'PACK_EVIDENCE_INCLUDED',
    () => {
      const pack = clonePack();
      pack[0].files.push({ path: 'docs/releases/v1.0.0.md', size: 1, mode: 420 });
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'PACK_EVIDENCE_INCLUDED',
    () => {
      const pack = clonePack();
      pack[0].files.push({ path: 'docs/releases/v1.1.0.md', size: 1, mode: 420 });
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'PACK_ENTRY_COUNT_MISMATCH',
    () => {
      const pack = clonePack();
      pack[0].entryCount += 1;
      return pack;
    },
  ]);
  variants.push([
    'PACK_ASSET_MISSING',
    () => {
      const pack = clonePack();
      pack[0].files = pack[0].files.filter((entry) => entry.path !== 'bin/agent-lark-send.mjs');
      pack[0].entryCount = pack[0].files.length;
      return pack;
    },
  ]);
  variants.push([
    'TARBALL_SIZE_EXCEEDED',
    () => {
      const pack = clonePack();
      pack[0].size = 9999999;
      return pack;
    },
  ]);
  for (const [code, makePack] of /** @type {Array<[string, () => any]>} */ (variants)) {
    const result = runGuard({ root: fixtureRoot, packJson: makePack() });
    assert.ok(codesFor(result).includes(code), `${code} not reported: ${JSON.stringify(codesFor(result))}`);
  }
  const duplicated = clonePack();
  duplicated[0].files.push({ ...duplicated[0].files[0] });
  duplicated[0].entryCount = duplicated[0].files.length;
  assert.ok(codesFor(runGuard({ root: fixtureRoot, packJson: duplicated })).includes('PACK_MANIFEST_INVALID'));
});

test('publishConfig requires exact { access: "public", provenance: true } and rejects drift', () => {
  withPackage(
    (pkg) => {
      pkg.publishConfig = { access: 'public', provenance: true };
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.equal(result.ok, true, JSON.stringify(result.findings));
    },
  );

  const invalidConfigs = [
    (pkg) => {
      delete pkg.publishConfig;
    },
    (pkg) => {
      pkg.publishConfig = null;
    },
    (pkg) => {
      pkg.publishConfig = [];
    },
    (pkg) => {
      pkg.publishConfig = { access: 'public' };
    },
    (pkg) => {
      pkg.publishConfig = { provenance: true };
    },
    (pkg) => {
      pkg.publishConfig = { access: 'restricted', provenance: true };
    },
    (pkg) => {
      pkg.publishConfig = { access: 'public', provenance: false };
    },
    (pkg) => {
      pkg.publishConfig = { access: 'public', provenance: 'true' };
    },
    (pkg) => {
      pkg.publishConfig = { access: 'public', provenance: true, tag: 'next' };
    },
    (pkg) => {
      pkg.publishConfig = { access: 'public', provenance: true, registry: 'https://example.invalid/' };
    },
  ];

  for (const mutate of invalidConfigs) {
    withPackage(mutate, () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(
        codesFor(result).includes('MF_FIELD_INVALID'),
        `invalid publishConfig was not rejected: ${JSON.stringify(result.findings)}`,
      );
      assert.ok(
        result.findings.some((finding) => finding.code === 'MF_FIELD_INVALID' && finding.path === 'publishConfig'),
        `expected MF_FIELD_INVALID on publishConfig: ${JSON.stringify(result.findings)}`,
      );
    });
  }

  const withWorkflow = clonePack();
  withWorkflow[0].files.push({ path: '.github/workflows/release.yml', size: 1, mode: 420 });
  withWorkflow[0].entryCount = withWorkflow[0].files.length;
  const workflowResult = runGuard({ root: fixtureRoot, packJson: withWorkflow });
  assert.ok(codesFor(workflowResult).includes('PACK_FORBIDDEN_ENTRY'));
});

test('content rules detect secrets, env placeholders, and packed package drift', () => {
  withFile(
    'README.md',
    `${fs.readFileSync(path.join(fixtureRoot, 'README.md'), 'utf8')}\ntoken ${'cli_' + '0123456789abcdef'}\n`,
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes('CONTENT_SECRET_FOUND'));
    },
  );
  withFile('.env.example', 'LARK_APP_SECRET=supersecretvalue123456\n', () => {
    const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
    assert.ok(codesFor(result).includes('CONTENT_ENV_EXAMPLE_INVALID'));
  });
  const source = withPackage(
    (pkg) => pkg,
    () => JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'package.json'), 'utf8')),
  );
  assert.equal(source.version, VERSION);
});

test('pack command failure is reported through an injected failing runner without invoking npm', () => {
  let calls = 0;
  const result = runGuard({
    root: fixtureRoot,
    packRunner: () => {
      calls += 1;
      return { error: 'simulated pack failure' };
    },
  });
  assert.equal(calls, 1);
  assert.ok(codesFor(result).includes('PACK_COMMAND_FAILED'));
});

test('nested .env files are forbidden at any depth except root .env.example', () => {
  for (const forbidden of ['src/.env', 'src/.env.local', 'examples/nested/.env.example', 'docs/.env.production']) {
    const pack = clonePack();
    pack[0].files.push({ path: forbidden, size: 1, mode: 420 });
    pack[0].entryCount = pack[0].files.length;
    const result = runGuard({ root: fixtureRoot, packJson: pack });
    assert.ok(
      codesFor(result).includes('PACK_FORBIDDEN_ENTRY'),
      `${forbidden} not rejected: ${JSON.stringify(codesFor(result))}`,
    );
  }
  const rootExample = clonePack();
  assert.ok(rootExample[0].files.some((entry) => entry.path === '.env.example'));
  assert.equal(runGuard({ root: fixtureRoot, packJson: rootExample }).ok, true);
});

test('metadata strictness rejects repository URL drift, non-0755 bins, and invalid pack sizes', () => {
  withPackage(
    (pkg) => {
      pkg.repository = { type: 'git', url: 'https://github.com/other-owner/other-repo.git' };
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes('MF_FIELD_INVALID'));
    },
  );
  withPackage(
    (pkg) => {
      pkg.repository = { type: 'git', url: 'git+https://github.com/JustinIanAI/agent-lark-ui.git' };
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.equal(result.ok, true, JSON.stringify(result.findings));
    },
  );
  const binPath = path.join(fixtureRoot, 'bin', 'agent-lark-send.mjs');
  const originalMode = fs.statSync(binPath).mode & 0o777;
  try {
    fs.chmodSync(binPath, 0o744);
    const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
    assert.ok(codesFor(result).includes('MF_BIN_INVALID'));
  } finally {
    fs.chmodSync(binPath, originalMode);
  }
  for (const mutate of [
    (pack) => {
      delete pack[0].size;
    },
    (pack) => {
      pack[0].size = -1;
    },
    (pack) => {
      pack[0].size = Number.NaN;
    },
    (pack) => {
      delete pack[0].unpackedSize;
    },
    (pack) => {
      pack[0].unpackedSize = -5;
    },
    (pack) => {
      pack[0].unpackedSize = Number.POSITIVE_INFINITY;
    },
  ]) {
    const pack = clonePack();
    mutate(pack);
    const result = runGuard({ root: fixtureRoot, packJson: pack });
    assert.ok(
      codesFor(result).includes('PACK_MANIFEST_INVALID'),
      `invalid size not rejected: ${JSON.stringify(codesFor(result))}`,
    );
  }
});

test('CLI supports --json, --help and exit codes 0/1/2', () => {
  const help = spawnSync(process.execPath, [GUARD_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const ok = spawnSync(process.execPath, [GUARD_PATH, '--root', fixtureRoot, '--no-pack', '--json'], {
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stderr);
  const payload = JSON.parse(ok.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.summary.packChecked, false);
  const invalidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-tarball-bad-'));
  try {
    fs.writeFileSync(path.join(invalidDir, 'package.json'), '{');
    const failed = spawnSync(process.execPath, [GUARD_PATH, '--root', invalidDir, '--no-pack', '--json'], {
      encoding: 'utf8',
    });
    assert.equal(failed.status, 1);
    const badPayload = JSON.parse(failed.stdout);
    assert.equal(badPayload.ok, false);
    assert.ok(badPayload.findings.some((finding) => finding.code === 'MF_PACKAGE_INVALID'));
  } finally {
    fs.rmSync(invalidDir, { recursive: true, force: true });
  }
  const usage = spawnSync(process.execPath, [GUARD_PATH, '--bogus-flag'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});

test('guard allows additive scripts, valid dependency semver ranges, and dynamic 1.3.0 version exclusions', () => {
  withPackage(
    (pkg) => {
      pkg.scripts['ci:helper'] = 'node scripts/helper.mjs';
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.equal(result.ok, true, JSON.stringify(result.findings));
    },
  );

  withPackage(
    (pkg) => {
      pkg.scripts['ci:empty'] = '   ';
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes('MF_SCRIPTS_INVALID'));
    },
  );

  withPackage(
    (pkg) => {
      pkg.scripts['check:tarball'] = 'echo hacked';
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes('MF_SCRIPTS_INVALID'));
    },
  );

  for (const validRange of ['^1.47.0', '~1.46.2', '>=1.46.0 <2.0.0', '1.46.0 - 1.50.0', '^1.46.0 || ^2.0.0']) {
    withPackage(
      (pkg) => {
        pkg.dependencies['@larksuiteoapi/node-sdk'] = validRange;
      },
      () => {
        const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
        assert.equal(result.ok, true, `valid range ${validRange} failed: ${JSON.stringify(result.findings)}`);
      },
    );
  }

  for (const invalidRange of ['latest', '*', 'not-semver', '', 'file:../sdk']) {
    withPackage(
      (pkg) => {
        pkg.dependencies['@larksuiteoapi/node-sdk'] = invalidRange;
      },
      () => {
        const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
        assert.ok(
          codesFor(result).includes('MF_DEPENDENCIES_INVALID'),
          `invalid range ${invalidRange} not rejected: ${JSON.stringify(codesFor(result))}`,
        );
      },
    );
  }

  withPackage(
    (pkg) => {
      delete pkg.dependencies['@larksuiteoapi/node-sdk'];
    },
    () => {
      const result = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(result).includes('MF_DEPENDENCIES_INVALID'));
    },
  );

  const futureVersion = '1.3.0';
  const makeFuturePack = () => {
    const pack = clonePack();
    pack[0].version = futureVersion;
    pack[0].filename = `agent-lark-ui-${futureVersion}.tgz`;
    return pack;
  };

  withPackage(
    (pkg) => {
      pkg.version = futureVersion;
      pkg.files = [...pkg.files, `!docs/releases/v${futureVersion}.md`];
    },
    () => {
      const okResult = runGuard({ root: fixtureRoot, packJson: makeFuturePack() });
      assert.equal(okResult.ok, true, JSON.stringify(okResult.findings));

      const leakedNotes = makeFuturePack();
      leakedNotes[0].files.push({ path: `docs/releases/v${futureVersion}.md`, size: 1, mode: 420 });
      leakedNotes[0].entryCount = leakedNotes[0].files.length;
      const leakedResult = runGuard({ root: fixtureRoot, packJson: leakedNotes });
      assert.ok(codesFor(leakedResult).includes('PACK_EVIDENCE_INCLUDED'));
    },
  );

  withPackage(
    (pkg) => {
      pkg.version = futureVersion;
      // Omit !docs/releases/v1.2.0.md
    },
    () => {
      const missingExclusion = runGuard({ root: fixtureRoot, packJson: makeFuturePack() });
      assert.ok(codesFor(missingExclusion).includes('MF_FILES_INVALID'));
    },
  );

  withPackage(
    (pkg) => {
      pkg.files = [...pkg.files, 'test'];
    },
    () => {
      const unexpectedEntry = runGuard({ root: fixtureRoot, packJson: clonePack() });
      assert.ok(codesFor(unexpectedEntry).includes('MF_FILES_INVALID'));
    },
  );
});

test('guard has zero external dependencies', () => {
  const source = fs.readFileSync(GUARD_PATH, 'utf8');
  const matches = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(matches.length > 0);
  assert.ok(
    matches.every(
      (specifier) =>
        specifier.startsWith('node:') ||
        specifier === './lib/guard-cli.mjs' ||
        specifier === './lib/guard-utils.mjs' ||
        specifier === './lib/secret-patterns.mjs',
    ),
  );
  for (const helperRel of ['scripts/lib/guard-cli.mjs', 'scripts/lib/guard-utils.mjs']) {
    const helperSource = fs.readFileSync(path.join(REPO_ROOT, helperRel), 'utf8');
    const helperSpecs = [...helperSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    assert.ok(helperSpecs.length > 0);
    assert.ok(helperSpecs.every((specifier) => specifier.startsWith('node:')));
  }
  const patternsSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/secret-patterns.mjs'), 'utf8');
  const patternSpecs = [...patternsSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(patternSpecs, []);
});
