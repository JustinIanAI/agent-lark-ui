import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SDK_DIRECT_IMPORT_ALLOWLIST,
  analyzeArchitecture,
  classifyLayer,
  collectImports,
} from '../scripts/check-arch.mjs';

function makeTempFixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-arch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('real repository passes check:arch across src/, bin/, and scripts/ (126+ modules)', () => {
  const result = analyzeArchitecture();
  assert.equal(result.errors.length, 0, `Unexpected architecture violations:\n${result.errors.join('\n')}`);
  assert.equal(result.cycles.length, 0);
  assert.ok(result.moduleCount >= 126, `Expected >= 126 scanned modules, got ${result.moduleCount}`);

  const scannedPaths = [...result.graph.keys()];
  assert.ok(scannedPaths.some((p) => p.startsWith('src/')));
  assert.ok(scannedPaths.some((p) => p.startsWith('bin/')));
  assert.ok(scannedPaths.some((p) => p.startsWith('scripts/')));

  // Confirm all five historical inversions are gone.
  assert.equal(result.graph.get('src/hitl-protocol.mjs')?.includes('src/table-card.mjs'), false);
  assert.equal(result.graph.get('src/config.mjs')?.includes('src/adapters/webhook.mjs'), false);
  assert.equal(result.graph.get('src/config.mjs')?.includes('src/media.mjs'), false);
  assert.equal(result.graph.get('src/config.mjs')?.includes('src/sdk.mjs'), false);
  assert.equal(result.graph.get('src/decision-delivery.mjs')?.includes('src/cli-helpers.mjs'), false);
  assert.equal(result.graph.get('src/reply-delivery.mjs')?.includes('src/cli-helpers.mjs'), false);
  assert.equal(result.graph.get('src/recall-delivery.mjs')?.includes('src/sdk.mjs'), false);
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/config.mjs'), false);
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/cli-helpers.mjs'), false);
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/image-send-cli.mjs'), false);
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/table-send-cli.mjs'), false);
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/reply-cli.mjs'), false);
});

test('shared default constants stay in sync across leaf defaults and re-exporters', async () => {
  const defaults = await import('../src/internal/defaults.mjs');
  const sdk = await import('../src/sdk.mjs');
  const media = await import('../src/media.mjs');
  const webhook = await import('../src/adapters/webhook.mjs');

  assert.equal(defaults.DEFAULT_FEISHU_API_TIMEOUT_MS, sdk.DEFAULT_FEISHU_API_TIMEOUT_MS);
  assert.equal(defaults.DEFAULT_MEDIA_STREAM_TIMEOUT_MS, media.DEFAULT_MEDIA_STREAM_TIMEOUT_MS);
  assert.equal(defaults.DEFAULT_WEBHOOK_MAX_RETRIES, webhook.DEFAULT_WEBHOOK_MAX_RETRIES);
  assert.deepEqual(defaults.WEBHOOK_FORMATS, webhook.WEBHOOK_FORMATS);
});

test('check:arch rejects synthetic bare import of @larksuiteoapi/node-sdk (static and dynamic)', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/config.mjs': `import * as lark from '@larksuiteoapi/node-sdk';\nexport const x = lark;\n`,
    'scripts/demo.mjs': `export async function run() { return import('@larksuiteoapi/node-sdk'); }\n`,
  });

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some(
      (err) =>
        err.includes('BARE_PACKAGE_VIOLATION') &&
        err.includes('src/config.mjs') &&
        err.includes('[protocol]') &&
        err.includes('@larksuiteoapi/node-sdk'),
    ),
    `Expected static bare import violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some(
      (err) =>
        err.includes('BARE_PACKAGE_VIOLATION') &&
        err.includes('scripts/demo.mjs') &&
        err.includes('[scripts]') &&
        err.includes('@larksuiteoapi/node-sdk'),
    ),
    `Expected dynamic bare import violation, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch rejects synthetic direct src/sdk.mjs import outside ratcheted allowlist', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/sdk.mjs': `export const SDK_PACKAGE = '@larksuiteoapi/node-sdk';\n`,
    'src/recall-delivery.mjs': `import { SDK_PACKAGE } from './sdk.mjs';\nexport const pkg = SDK_PACKAGE;\n`,
  });

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some(
      (err) =>
        err.includes('SDK_BOUNDARY_VIOLATION') &&
        err.includes('src/recall-delivery.mjs') &&
        err.includes('src/sdk.mjs'),
    ),
    `Expected SDK_BOUNDARY_VIOLATION, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch rejects synthetic transitive src/channels/ -> src/cli-helpers.mjs edge', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/cli-helpers.mjs': `export class UsageError extends Error {}\n`,
    'src/reply-delivery.mjs': `import { UsageError } from './cli-helpers.mjs';\nexport function deliver() { return new UsageError('x'); }\n`,
    'src/channels/demo.mjs': `import { deliver } from '../reply-delivery.mjs';\nexport const run = deliver;\n`,
  });

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some(
      (err) =>
        err.includes('TRANSITIVE_LAYER_VIOLATION') &&
        err.includes('src/channels/demo.mjs [channels]') &&
        err.includes('src/cli-helpers.mjs [cli]') &&
        err.includes('src/channels/demo.mjs -> src/reply-delivery.mjs -> src/cli-helpers.mjs'),
    ),
    `Expected transitive channels -> cli violation, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch rejects synthetic bin/ -> src/internal/ violation', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/internal/utils.mjs': `export const ok = true;\n`,
    'bin/agent-lark-demo.mjs': `import { ok } from '../src/internal/utils.mjs';\nconsole.log(ok);\n`,
  });

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some(
      (err) =>
        err.includes('LAYER_VIOLATION') &&
        err.includes('bin/agent-lark-demo.mjs [bin]') &&
        err.includes('src/internal/utils.mjs [internal]'),
    ),
    `Expected bin -> internal LAYER_VIOLATION, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch rejects synthetic protocol -> card-rendering inversion and ignores node:* built-ins', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/table-card.mjs': `import fs from 'node:fs';\nexport const render = () => fs;\n`,
    'src/hitl-protocol.mjs': `import { render } from './table-card.mjs';\nexport const check = render;\n`,
  });

  const collected = collectImports(path.join(rootDir, 'src/table-card.mjs'), rootDir);
  assert.deepEqual(collected.bare, []);
  assert.equal(classifyLayer('src/hitl-protocol.mjs'), 'protocol');
  assert.equal(classifyLayer('src/table-card.mjs'), 'card-rendering');

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some(
      (err) =>
        err.includes('LAYER_VIOLATION') &&
        err.includes('src/hitl-protocol.mjs [protocol]') &&
        err.includes('src/table-card.mjs [card-rendering]'),
    ),
    `Expected protocol -> card-rendering LAYER_VIOLATION, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch enforces one-way layering for src/hitl-store/* and src/inbound-inbox/*', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/hitl-store/policy.mjs': `import { store } from './storage.mjs';\nexport const p = store;\n`,
    'src/hitl-store/storage.mjs': `import { leases } from './leases.mjs';\nexport const store = leases;\n`,
    'src/hitl-store/leases.mjs': `export const leases = 1;\n`,
    'src/templates/demo.mjs': `import { p } from '../hitl-store/policy.mjs';\nexport const t = p;\n`,
    'src/security/demo.mjs': `import { p } from '../hitl-store/policy.mjs';\nexport const s = p;\n`,
    'src/inbound-inbox/policy.mjs': `import { st } from './storage.mjs';\nexport const ip = st;\n`,
    'src/inbound-inbox/storage.mjs': `import { b } from './batching.mjs';\nexport const st = b;\n`,
    'src/inbound-inbox/batching.mjs': `export const b = 1;\n`,
  });

  assert.equal(classifyLayer('src/hitl-store/policy.mjs'), 'leaf');
  assert.equal(classifyLayer('src/inbound-inbox/policy.mjs'), 'leaf');

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some((err) =>
      err.includes('FORBIDDEN_EDGE: src/hitl-store/policy.mjs -> src/hitl-store/storage.mjs'),
    ),
    `Expected hitl-store policy leaf violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) =>
      err.includes('FORBIDDEN_EDGE: src/hitl-store/storage.mjs -> src/hitl-store/leases.mjs'),
    ),
    `Expected hitl-store storage layering violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) => err.includes('FORBIDDEN_EDGE: src/templates/demo.mjs -> src/hitl-store/policy.mjs')),
    `Expected templates -> hitl-store/* violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) => err.includes('FORBIDDEN_EDGE: src/security/demo.mjs -> src/hitl-store/policy.mjs')),
    `Expected security -> hitl-store/* violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) =>
      err.includes('FORBIDDEN_EDGE: src/inbound-inbox/policy.mjs -> src/inbound-inbox/storage.mjs'),
    ),
    `Expected inbound-inbox policy leaf violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) =>
      err.includes('FORBIDDEN_EDGE: src/inbound-inbox/storage.mjs -> src/inbound-inbox/batching.mjs'),
    ),
    `Expected inbound-inbox storage layering violation, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch permits src/card-primitives.mjs -> src/internal/* and blocks non-internal imports', (t) => {
  const allowedRoot = makeTempFixture(t, {
    'src/internal/utils.mjs': `export const isValidImageKey = () => true;\n`,
    'src/card-primitives.mjs': `import { isValidImageKey } from './internal/utils.mjs';\nexport const ok = isValidImageKey;\n`,
  });
  const allowedResult = analyzeArchitecture({ rootDir: allowedRoot });
  assert.deepEqual(allowedResult.errors, []);

  const forbiddenRoot = makeTempFixture(t, {
    'src/logger.mjs': `export const log = () => {};\n`,
    'src/card-primitives.mjs': `import { log } from './logger.mjs';\nexport const run = log;\n`,
  });
  const forbiddenResult = analyzeArchitecture({ rootDir: forbiddenRoot });
  assert.ok(
    forbiddenResult.errors.some(
      (err) => err.includes('FORBIDDEN_EDGE') && err.includes('src/card-primitives.mjs -> src/logger.mjs'),
    ),
    `Expected FORBIDDEN_EDGE for src/card-primitives.mjs -> src/logger.mjs, got: ${JSON.stringify(forbiddenResult.errors)}`,
  );
});

test('check:arch enforces one-way boundaries and zero node:fs in pure src/reply/ modules and src/bridge/ leaves', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/config.mjs': `export const x = 1;\n`,
    'src/reply/markdown.mjs': `import fs from 'node:fs';\nimport { x } from '../config.mjs';\nexport const y = [fs, x];\n`,
    'src/bridge/enrichment.mjs': `export const enrich = () => {};\n`,
    'src/bridge/gating.mjs': `import { enrich } from './enrichment.mjs';\nexport const gate = enrich;\n`,
  });

  assert.equal(classifyLayer('src/reply/markdown.mjs'), 'card-rendering');
  assert.equal(classifyLayer('src/reply/delivery.mjs'), 'delivery');
  assert.equal(classifyLayer('src/bridge/gating.mjs'), 'delivery');
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/bridge.mjs'), false);
  assert.equal(SDK_DIRECT_IMPORT_ALLOWLIST.has('src/bridge/runtime.mjs'), true);

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some((err) => err.includes('FORBIDDEN_BUILTIN') && err.includes('src/reply/markdown.mjs')),
    `Expected FORBIDDEN_BUILTIN for node:fs in src/reply/markdown.mjs, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some(
      (err) => err.includes('FORBIDDEN_EDGE') && err.includes('src/reply/markdown.mjs -> src/config.mjs'),
    ),
    `Expected FORBIDDEN_EDGE for src/reply/markdown.mjs -> src/config.mjs, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some(
      (err) => err.includes('FORBIDDEN_EDGE') && err.includes('src/bridge/gating.mjs -> src/bridge/enrichment.mjs'),
    ),
    `Expected FORBIDDEN_EDGE for src/bridge/gating.mjs -> src/bridge/enrichment.mjs, got: ${JSON.stringify(result.errors)}`,
  );
});

test('check:arch enforces protocol/delivery classification and one-way layering for src/config/* and src/decision-delivery/*', (t) => {
  const rootDir = makeTempFixture(t, {
    'src/config.mjs': `export { loadConfig } from './config/load.mjs';\n`,
    'src/config/env-file.mjs': `import { redactUrl } from './redact.mjs';\nexport const env = redactUrl;\n`,
    'src/config/redact.mjs': `import { loadConfig } from './load.mjs';\nexport const redactUrl = loadConfig;\n`,
    'src/config/load.mjs': `import { loadConfig as outer } from '../config.mjs';\nexport const loadConfig = outer;\n`,
    'src/decision-delivery.mjs': `export { sendDecisionRequest } from './decision-delivery/send.mjs';\n`,
    'src/decision-delivery/shared.mjs': `import { sendDecisionRequest } from './send.mjs';\nexport const shared = sendDecisionRequest;\n`,
    'src/decision-delivery/send.mjs': `import { sendDecisionRequest as outer } from '../decision-delivery.mjs';\nexport const sendDecisionRequest = outer;\n`,
  });

  assert.equal(classifyLayer('src/config/env-file.mjs'), 'protocol');
  assert.equal(classifyLayer('src/config/redact.mjs'), 'protocol');
  assert.equal(classifyLayer('src/config/load.mjs'), 'protocol');
  assert.equal(classifyLayer('src/decision-delivery/shared.mjs'), 'delivery');
  assert.equal(classifyLayer('src/decision-delivery/lifecycle.mjs'), 'delivery');
  assert.equal(classifyLayer('src/decision-delivery/execution.mjs'), 'delivery');
  assert.equal(classifyLayer('src/decision-delivery/status.mjs'), 'delivery');
  assert.equal(classifyLayer('src/decision-delivery/send.mjs'), 'delivery');

  const result = analyzeArchitecture({ rootDir });
  assert.ok(
    result.errors.some((err) => err.includes('FORBIDDEN_EDGE: src/config/env-file.mjs -> src/config/redact.mjs')),
    `Expected config/env-file leaf violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) => err.includes('FORBIDDEN_EDGE: src/config/redact.mjs -> src/config/load.mjs')),
    `Expected config/redact leaf violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) => err.includes('FORBIDDEN_EDGE: src/config/load.mjs -> src/config.mjs')),
    `Expected config/load -> outer facade violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) =>
      err.includes('FORBIDDEN_EDGE: src/decision-delivery/shared.mjs -> src/decision-delivery/send.mjs'),
    ),
    `Expected decision-delivery/shared leaf violation, got: ${JSON.stringify(result.errors)}`,
  );
  assert.ok(
    result.errors.some((err) =>
      err.includes('FORBIDDEN_EDGE: src/decision-delivery/send.mjs -> src/decision-delivery.mjs'),
    ),
    `Expected decision-delivery/send -> outer facade violation, got: ${JSON.stringify(result.errors)}`,
  );
});

test('config and decision-delivery facades preserve PACKAGE_ROOT and public exports', async () => {
  const config = await import('../src/config.mjs');
  const delivery = await import('../src/decision-delivery.mjs');
  const expectedRoot = path.resolve(import.meta.dirname, '..');

  assert.equal(config.PACKAGE_ROOT, expectedRoot);
  assert.equal(delivery.DEFAULT_STORE_PATH, path.join(expectedRoot, '.runtime', 'hitl-requests.json'));
});
