import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { RULES, runGuard } from '../scripts/docs-link-guard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_PATH = fileURLToPath(new URL('../scripts/docs-link-guard.mjs', import.meta.url));

function makeFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-docs-link-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function withFixture(files, fn) {
  const root = makeFixture(files);
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function codesFor(result) {
  return result.findings.map((finding) => finding.code);
}

test('RULES exposes the four C3 codes', () => {
  assert.deepEqual([...RULES].sort(), [
    'DOCS_INTERNAL_VOCAB',
    'DOCS_LINK_BROKEN',
    'DOCS_LINK_OUTSIDE_ROOT',
    'README_INTERNAL_VOCAB',
  ]);
});

test('repository docs pass the docs-link guard', () => {
  const result = runGuard({ root: REPO_ROOT });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.equal(result.summary.findings, 0);
});

test('valid relative links, anchors, external links, inline code and fences pass', () => {
  withFixture(
    {
      'README.md': [
        '# Readme',
        '',
        'See [Quickstart](docs/QUICKSTART.md) and [anchor](docs/QUICKSTART.md#install).',
        'External [site](https://example.com) and [mail](mailto:test@example.com).',
        'Inline `[broken](docs/missing.md)` is ignored.',
        '```md',
        '[broken](docs/also-missing.md)',
        '```',
        '<a href="docs/QUICKSTART.md">html link</a>',
        '',
      ].join('\n'),
      'docs/QUICKSTART.md': '# Quickstart\n\n[Readme](../README.md)\n',
      'docs/CURRENT.md': '# Current\n\n[Quickstart](QUICKSTART.md)\n',
    },
    (root) => {
      const result = runGuard({ root });
      assert.equal(result.ok, true, JSON.stringify(result.findings));
      assert.equal(result.summary.filesChecked, 3);
    },
  );
});

test('broken and escaping relative links fail closed', () => {
  withFixture(
    {
      'README.md': '# Readme\n\n[Missing](docs/MISSING.md)\n\n[Escape](../outside.md)\n',
      'docs/QUICKSTART.md': '# Quickstart\n\n[Broken](nope.md)\n',
    },
    (root) => {
      const result = runGuard({ root });
      assert.equal(result.ok, false);
      const codes = codesFor(result);
      assert.ok(codes.includes('DOCS_LINK_BROKEN'));
      assert.ok(codes.includes('DOCS_LINK_OUTSIDE_ROOT'));
      const broken = result.findings.find(
        (finding) => finding.code === 'DOCS_LINK_BROKEN' && finding.file === 'docs/QUICKSTART.md',
      );
      assert.ok(broken);
      assert.equal(broken.target, 'nope.md');
      assert.ok(result.findings.some((finding) => finding.file === 'README.md' && finding.code === 'DOCS_LINK_BROKEN'));
    },
  );
});

test('README and docs internal vocabulary fail with file-specific codes', () => {
  withFixture(
    {
      'README.md': '# Readme\n\nADR-001 and LoopX and specs/notes.md\n',
      'docs/QUICKSTART.md': '# Quickstart\n\nREQ-W4-001 mentions specs/internal.md\n',
    },
    (root) => {
      const result = runGuard({ root });
      assert.equal(result.ok, false);
      assert.ok(codesFor(result).includes('README_INTERNAL_VOCAB'));
      assert.ok(codesFor(result).includes('DOCS_INTERNAL_VOCAB'));
      const readme = result.findings
        .filter((finding) => finding.code === 'README_INTERNAL_VOCAB')
        .map((finding) => finding.target);
      assert.ok(readme.includes('ADR-'));
      assert.ok(readme.includes('LoopX'));
      assert.ok(readme.includes('specs/'));
    },
  );
});

test('release notes allow historical docs but reject current-version specs links', () => {
  withFixture(
    {
      'package.json': JSON.stringify({ name: 'agent-lark-ui', version: '1.1.0' }),
      'README.md': '# Readme\n',
      'docs/releases/v0.6.0.md': '# v0.6.0\n\n[Old](../specs/whatever.md)\n',
      'docs/releases/v1.0.0.md': '# v1.0.0\n\n[Historical](../specs/feature.md)\n',
      'docs/releases/v1.1.0.md': '# v1.1.0\n\n[Current](../specs/feature.md)\n',
      'docs/specs/feature.md': '# Feature\n',
    },
    (root) => {
      const result = runGuard({ root });
      assert.equal(result.ok, false);
      const vocab = result.findings.filter((finding) => finding.code === 'DOCS_INTERNAL_VOCAB');
      assert.equal(vocab.length, 1);
      assert.equal(vocab[0].file, 'docs/releases/v1.1.0.md');
      assert.equal(vocab[0].target, 'specs/');
    },
  );
});

test('CLI supports --json, --help and exit codes 0/1/2', () => {
  const help = spawnSync(process.execPath, [GUARD_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const ok = spawnSync(process.execPath, [GUARD_PATH, '--json'], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.equal(ok.status, 0, ok.stderr);
  const payload = JSON.parse(ok.stdout);
  assert.equal(payload.ok, true);
  const bad = makeFixture({ 'README.md': '# Readme\n\n[Broken](missing.md)\n' });
  try {
    const failed = spawnSync(process.execPath, [GUARD_PATH, '--root', bad, '--json'], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    const failedPayload = JSON.parse(failed.stdout);
    assert.equal(failedPayload.ok, false);
    assert.ok(codesFor(failedPayload).includes('DOCS_LINK_BROKEN'));
  } finally {
    fs.rmSync(bad, { recursive: true, force: true });
  }
  const usage = spawnSync(process.execPath, [GUARD_PATH, '--unknown-flag'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});

test('guard imports only Node builtins and shared guard helpers', () => {
  const source = fs.readFileSync(GUARD_PATH, 'utf8');
  const specs = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specs.length > 0);
  assert.ok(
    specs.every(
      (specifier) =>
        specifier.startsWith('node:') || specifier === './lib/guard-cli.mjs' || specifier === './lib/guard-utils.mjs',
    ),
  );
  for (const helperRel of ['scripts/lib/guard-cli.mjs', 'scripts/lib/guard-utils.mjs']) {
    const helperSource = fs.readFileSync(path.join(REPO_ROOT, helperRel), 'utf8');
    const helperSpecs = [...helperSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    assert.ok(helperSpecs.length > 0);
    assert.ok(helperSpecs.every((specifier) => specifier.startsWith('node:')));
  }
});

test('repository docs document recall, one-step ACK, additive fields and the onboarding boundary', () => {
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  const quickstart = read('docs/QUICKSTART.md');
  const integrations = read('docs/INTEGRATIONS.md');
  const onboarding = read('docs/AGENT-ONBOARDING.md');
  const protocol = read('docs/protocol.md');
  const skill = read('skills/agent-lark-ui/SKILL.md');
  for (const token of [
    'im.message.recalled_v1',
    'agent-lark-ui recall --message-id',
    '--ack-message-id',
    '--ack-lease-id',
    '--no-reaction',
    'AGENT_LARK_INBOUND_EARLY_FLUSH',
    'AGENT_LARK_INBOUND_APPEND_MERGE',
    'delivery_intent',
    'append_of',
    'recalled',
    'registerApp',
    'addons',
  ]) {
    assert.ok(quickstart.includes(token), `QUICKSTART missing ${token}`);
  }
  assert.match(quickstart, /one-way|downgrade/i);
  for (const token of ['agent-lark-ui recall', '--ack-message-id', 'delivery_intent', 'append_of', 'recalled']) {
    assert.ok(integrations.includes(token), `INTEGRATIONS missing ${token}`);
  }
  for (const token of ['registerApp', 'addons', 'recalled', 'agent-lark-ui recall']) {
    assert.ok(onboarding.includes(token), `AGENT-ONBOARDING missing ${token}`);
  }
  for (const token of ['im.message.recalled_v1', 'ack_message_id', 'ack_lease_id', 'INBOUND_ACK_FAILED']) {
    assert.ok(protocol.includes(token), `protocol missing ${token}`);
  }
  for (const token of ['agent-lark-ui recall', 'recalled', 'delivery_intent', 'append_of', '--ack-message-id']) {
    assert.ok(skill.includes(token), `SKILL missing ${token}`);
  }
  for (const rel of [
    'README.md',
    'docs/QUICKSTART.md',
    'docs/INTEGRATIONS.md',
    'docs/AGENT-ONBOARDING.md',
    'docs/protocol.md',
    'skills/agent-lark-ui/SKILL.md',
  ]) {
    const text = read(rel);
    assert.equal(/agent-lark-ui\s+onboard\b/.test(text), false, `${rel} must not advertise onboard`);
    assert.equal(/--profile\s+(?:full|minimal)/.test(text), false, `${rel} must not advertise onboard profiles`);
  }
});
