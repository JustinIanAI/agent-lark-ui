#!/usr/bin/env node
/**
 * Zero-dependency architecture & layering boundary guard.
 *
 * Enforces across `src/**\/*.mjs`, `bin/**\/*.mjs`, and `scripts/**\/*.mjs`:
 *   1. Zero circular dependencies (static + dynamic imports).
 *   2. Explicit layer-matrix boundaries with clear source/target layer
 *      diagnostics and permitted alternatives.
 *   3. Transitive-dependency bans so upper layers (e.g. `cli`) cannot leak
 *      indirectly into `channels`, `delivery`, `protocol`, or `card-rendering`.
 *   4. Bare package import guard rejecting direct `@larksuiteoapi/node-sdk`
 *      (and unallowed external package) imports outside `src/sdk.mjs`.
 *   5. Ratcheted allowlist for existing direct `src/sdk.mjs` callers so no new
 *      module bypasses `src/channels/`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SCAN_DIRS = Object.freeze(['src', 'bin', 'scripts']);

/**
 * Explicit layer classification for top-level `src/*.mjs` modules.
 * Any new top-level `src/*.mjs` must be registered here so layering stays
 * explicit and never silently drifts.
 */
export const SRC_TOP_LEVEL_LAYERS = Object.freeze({
  // Stateless / storage / utility leaf modules
  'src/audit-metrics.mjs': 'leaf',
  'src/card-budget.mjs': 'leaf',
  'src/card-primitives.mjs': 'leaf',
  'src/context-hint.mjs': 'leaf',
  'src/dedupe.mjs': 'leaf',
  'src/error-redact.mjs': 'leaf',
  'src/feed-dedup.mjs': 'leaf',
  'src/hitl-store.mjs': 'leaf',
  'src/im-capability.mjs': 'leaf',
  'src/inbound-ack.mjs': 'leaf',
  'src/inbound-inbox.mjs': 'leaf',
  'src/inbox-consumer.mjs': 'leaf',
  'src/logger.mjs': 'leaf',
  'src/markdown-normalize.mjs': 'leaf',
  'src/media.mjs': 'leaf',
  'src/merge-forward.mjs': 'leaf',
  'src/messages.mjs': 'leaf',
  'src/outbox-store.mjs': 'leaf',
  'src/outbox-worker.mjs': 'leaf',
  'src/pkg-meta.mjs': 'leaf',
  'src/reactions.mjs': 'leaf',
  'src/secret-scrub.mjs': 'leaf',
  'src/table-spec.mjs': 'leaf',

  // IM transport SDK wrapper
  'src/sdk.mjs': 'sdk',

  // Core config & HITL protocol layer
  'src/config.mjs': 'protocol',
  'src/hitl-protocol.mjs': 'protocol',

  // Card 2.0 rendering & compositional UI layer
  'src/blocks-guarded.mjs': 'card-rendering',
  'src/blocks.mjs': 'card-rendering',
  'src/hitl-card.mjs': 'card-rendering',
  'src/l4-pipeline.mjs': 'card-rendering',
  'src/review-blocks.mjs': 'card-rendering',
  'src/table-card.mjs': 'card-rendering',
  'src/ui-composer.mjs': 'card-rendering',

  // Domain delivery, pipelines, callbacks, and runtimes
  'src/bridge.mjs': 'delivery',
  'src/decision-delivery.mjs': 'delivery',
  'src/decision-pipeline.mjs': 'delivery',
  'src/decision-send-service.mjs': 'delivery',
  'src/decision-send.mjs': 'delivery',
  'src/hitl-callback.mjs': 'delivery',
  'src/image-send.mjs': 'delivery',
  'src/outbox-runtime.mjs': 'delivery',
  'src/recall-delivery.mjs': 'delivery',
  'src/reply-delivery.mjs': 'delivery',
  'src/reply.mjs': 'delivery',
  'src/table-send.mjs': 'delivery',

  // MCP server layer
  'src/mcp-server.mjs': 'mcp',
  'src/mcp-wait.mjs': 'mcp',

  // CLI helpers, subcommands, and public barrel
  'src/bridge-cli.mjs': 'cli',
  'src/cli-doctor.mjs': 'cli',
  'src/cli-helpers.mjs': 'cli',
  'src/cli-inbox.mjs': 'cli',
  'src/cli-init.mjs': 'cli',
  'src/cli-meta.mjs': 'cli',
  'src/cli-setup-fs.mjs': 'cli',
  'src/cli-setup.mjs': 'cli',
  'src/cli.mjs': 'cli',
  'src/decision-send-cli-args.mjs': 'cli',
  'src/decision-send-cli.mjs': 'cli',
  'src/decision-send-modes.mjs': 'cli',
  'src/image-send-cli.mjs': 'cli',
  'src/index.mjs': 'cli',
  'src/mcp-cli.mjs': 'cli',
  'src/recall.mjs': 'cli',
  'src/reply-cli.mjs': 'cli',
  'src/table-send-cli.mjs': 'cli',
});

/**
 * Permitted direct target layers for each source layer.
 * Direct `sdk` imports are additionally gated by `SDK_DIRECT_IMPORT_ALLOWLIST`.
 */
export const ALLOWED_LAYER_DEPS = Object.freeze({
  internal: Object.freeze([]),
  leaf: Object.freeze(['internal', 'leaf']),
  sdk: Object.freeze(['internal']),
  protocol: Object.freeze(['internal', 'leaf', 'protocol']),
  'card-rendering': Object.freeze(['internal', 'leaf', 'protocol', 'card-rendering']),
  adapters: Object.freeze(['internal', 'leaf', 'adapters']),
  delivery: Object.freeze(['internal', 'leaf', 'protocol', 'card-rendering', 'adapters', 'delivery', 'sdk']),
  channels: Object.freeze(['internal', 'leaf', 'protocol', 'card-rendering', 'delivery', 'channels']),
  mcp: Object.freeze(['internal', 'leaf', 'protocol', 'card-rendering', 'delivery', 'channels', 'mcp', 'sdk']),
  cli: Object.freeze([
    'internal',
    'leaf',
    'protocol',
    'card-rendering',
    'adapters',
    'delivery',
    'channels',
    'mcp',
    'cli',
    'sdk',
  ]),
  bin: Object.freeze(['cli', 'mcp']),
  scripts: Object.freeze(['internal', 'scripts']),
});

/**
 * Transitive target layers that a source layer must never reach even through
 * intermediate modules.
 */
export const FORBIDDEN_TRANSITIVE_LAYERS = Object.freeze({
  internal: Object.freeze([
    'internal',
    'leaf',
    'sdk',
    'protocol',
    'card-rendering',
    'adapters',
    'delivery',
    'channels',
    'mcp',
    'cli',
    'bin',
    'scripts',
  ]),
  leaf: Object.freeze([
    'sdk',
    'protocol',
    'card-rendering',
    'adapters',
    'delivery',
    'channels',
    'mcp',
    'cli',
    'bin',
    'scripts',
  ]),
  protocol: Object.freeze([
    'card-rendering',
    'delivery',
    'channels',
    'adapters',
    'sdk',
    'mcp',
    'cli',
    'bin',
    'scripts',
  ]),
  'card-rendering': Object.freeze(['delivery', 'channels', 'adapters', 'sdk', 'mcp', 'cli', 'bin', 'scripts']),
  adapters: Object.freeze([
    'protocol',
    'card-rendering',
    'delivery',
    'channels',
    'sdk',
    'mcp',
    'cli',
    'bin',
    'scripts',
  ]),
  delivery: Object.freeze(['cli', 'bin', 'scripts', 'channels', 'mcp']),
  channels: Object.freeze(['cli', 'bin', 'scripts', 'sdk', 'mcp', 'adapters']),
  mcp: Object.freeze(['cli', 'bin', 'scripts']),
});

/**
 * Ratcheted allowlist of existing modules permitted to import `src/sdk.mjs`
 * directly. Only shrink this list as callers migrate to `src/channels/`.
 */
export const SDK_DIRECT_IMPORT_ALLOWLIST = Object.freeze(
  new Set([
    'src/bridge-cli.mjs',
    'src/bridge/runtime.mjs',
    'src/channels/feishu-runtime.mjs',
    'src/cli-doctor.mjs',
    'src/index.mjs',
    'src/mcp-server.mjs',
    'src/outbox-runtime.mjs',
    'src/recall.mjs',
  ]),
);

export const PURE_REPLY_RENDERING_MODULES = Object.freeze(
  new Set(['src/reply/errors.mjs', 'src/reply/markdown.mjs', 'src/reply/card-builder.mjs']),
);

/**
 * Bare package imports permitted in specific modules. Any other bare package
 * import (excluding `node:*` built-ins) fails `check:arch`.
 */
export const BARE_PACKAGE_ALLOWLIST = Object.freeze(
  new Map([['@larksuiteoapi/node-sdk', Object.freeze(new Set(['src/sdk.mjs']))]]),
);

const LAYER_ALTERNATIVES = Object.freeze({
  internal: 'keep src/internal/* zero-dependency with Node built-ins only',
  leaf: 'depend only on src/internal/* or stateless leaf helpers',
  sdk: 'depend only on src/internal/* defaults',
  protocol: 'extract shared pure types/constants into src/internal/* or src/table-spec.mjs',
  'card-rendering': 'depend only on protocol, capability, or card-primitives modules',
  adapters: 'use src/pkg-meta.mjs, src/internal/defaults.mjs, or stateless leaves instead of config/CLI/SDK',
  delivery: 'extract shared errors/helpers into src/internal/* or src/secret-scrub.mjs instead of CLI modules',
  channels: 'import extracted delivery modules (not CLI helpers, SDK, or adapters)',
  mcp: 'resolve channels via ctx / createChannelRegistry and avoid CLI modules',
  cli: 'keep bin/ and scripts/ outside src/ imports',
  bin: 'keep bin/* as thin shims importing only CLI/MCP entrypoints (src/*-cli.mjs, src/cli.mjs, src/cli-meta.mjs, src/mcp-server.mjs)',
  scripts:
    'keep scripts/* self-contained (scripts/* and zero-dependency src/internal/* only, without runtime src/ or bin/ modules)',
});

/**
 * Fine-grained intra-layer invariants that refine the layer matrix.
 */
const FINE_GRAINED_RULES = Object.freeze([
  {
    from: (rel) => rel.startsWith('src/templates/'),
    to: (rel) => rel === 'src/hitl-store.mjs' || rel.startsWith('src/hitl-store/'),
    reason: 'Templates must import redaction helpers from src/security/redact.mjs, not src/hitl-store*',
  },
  {
    from: (rel) =>
      rel.startsWith('src/templates/') && rel !== 'src/templates/pr-review.mjs' && rel !== 'src/templates/index.mjs',
    to: (rel) => rel === 'src/templates/pr-review.mjs',
    reason:
      'Non-PR templates must import TemplateValidationError from src/templates/shared.mjs, not src/templates/pr-review.mjs',
  },
  {
    from: (rel) => rel.startsWith('src/security/'),
    to: (rel) => rel === 'src/hitl-store.mjs' || rel.startsWith('src/hitl-store/') || rel.startsWith('src/channels/'),
    reason: 'src/security/* must stay a stateless leaf with no store or channel dependencies',
  },
  {
    from: (rel) => rel === 'src/table-card.mjs',
    to: (rel) => rel === 'src/hitl-card.mjs',
    reason: 'src/table-card.mjs must import shared helpers from src/card-primitives.mjs',
  },
  {
    from: (rel) => rel === 'src/channels/feishu.mjs',
    to: (rel) => rel === 'src/channels/index.mjs',
    reason: 'Channel adapters must import from ./contract.mjs, not the barrel ./index.mjs',
  },
  {
    from: (rel) => rel === 'src/secret-scrub.mjs',
    to: () => true,
    reason: 'src/secret-scrub.mjs must remain a zero-dependency leaf module',
  },
  {
    from: (rel) => rel === 'src/pkg-meta.mjs',
    to: () => true,
    reason: 'src/pkg-meta.mjs must remain a zero-dependency leaf module',
  },
  {
    from: (rel) => rel === 'src/card-primitives.mjs',
    to: (rel) => !rel.startsWith('src/internal/'),
    reason:
      'src/card-primitives.mjs must remain a stateless leaf importing only zero-dependency src/internal/* modules',
  },
  {
    from: (rel) => rel.startsWith('src/mcp/handlers/'),
    to: (rel) => rel === 'src/sdk.mjs' || rel === 'src/channels/feishu.mjs',
    reason:
      'MCP handlers must resolve channels via ctx / createChannelRegistry, not import src/sdk.mjs or src/channels/feishu.mjs directly',
  },
  {
    from: (rel) => rel === 'src/config.mjs' || rel.startsWith('src/config/'),
    to: (rel) => rel === 'src/adapters/webhook.mjs' || rel === 'src/media.mjs' || rel === 'src/sdk.mjs',
    reason:
      'src/config* must import shared defaults from src/internal/defaults.mjs, not adapter, media, or SDK modules',
  },
  {
    from: (rel) =>
      rel === 'src/ui-composer.mjs' ||
      rel === 'src/blocks.mjs' ||
      rel === 'src/review-blocks.mjs' ||
      rel === 'src/blocks-guarded.mjs',
    to: (rel) => rel.startsWith('src/templates/'),
    reason: 'Card rendering primitives (src/ui-composer.mjs, src/blocks.mjs) must not import from src/templates/*',
  },
  {
    from: (rel) => rel === 'src/audit/metrics.mjs',
    to: () => true,
    reason: 'src/audit/metrics.mjs must remain a zero-dependency pure module',
  },
  {
    from: (rel) => rel === 'src/audit/policy.mjs',
    to: (rel) =>
      rel === 'src/audit-metrics.mjs' ||
      rel === 'src/audit/reconcile.mjs' ||
      rel === 'src/audit/rotation.mjs' ||
      rel === 'src/audit/storage.mjs',
    reason: 'src/audit/policy.mjs must remain a one-way leaf within the audit domain',
  },
  {
    from: (rel) => rel === 'src/hitl-store/policy.mjs',
    to: (rel) =>
      rel === 'src/hitl-store.mjs' || (rel.startsWith('src/hitl-store/') && rel !== 'src/hitl-store/policy.mjs'),
    reason: 'src/hitl-store/policy.mjs must remain a one-way leaf within the hitl-store domain',
  },
  {
    from: (rel) => rel === 'src/hitl-store/storage.mjs' || rel === 'src/hitl-store/storage-async.mjs',
    to: (rel) =>
      rel === 'src/hitl-store.mjs' ||
      rel === 'src/hitl-store/store.mjs' ||
      rel === 'src/hitl-store/generations.mjs' ||
      rel === 'src/hitl-store/maintenance.mjs' ||
      rel === 'src/hitl-store/supersession.mjs' ||
      rel === 'src/hitl-store/leases.mjs' ||
      rel === 'src/hitl-store/receipts.mjs',
    reason: 'src/hitl-store/storage*.mjs must stay below domain modules and the store facade',
  },
  {
    from: (rel) => rel.startsWith('src/hitl-store/') && rel !== 'src/hitl-store/store.mjs',
    to: (rel) => rel === 'src/hitl-store.mjs' || rel === 'src/hitl-store/store.mjs',
    reason: 'src/hitl-store/* submodules must not import the facade src/hitl-store.mjs or composition root store.mjs',
  },
  {
    from: (rel) => rel === 'src/inbound-inbox/policy.mjs',
    to: (rel) =>
      rel === 'src/inbound-inbox.mjs' ||
      (rel.startsWith('src/inbound-inbox/') && rel !== 'src/inbound-inbox/policy.mjs'),
    reason: 'src/inbound-inbox/policy.mjs must remain a one-way leaf within the inbound-inbox domain',
  },
  {
    from: (rel) => rel === 'src/inbound-inbox/storage.mjs',
    to: (rel) =>
      rel === 'src/inbound-inbox.mjs' ||
      rel === 'src/inbound-inbox/inbox.mjs' ||
      rel === 'src/inbound-inbox/batching.mjs' ||
      rel === 'src/inbound-inbox/lifecycle.mjs' ||
      rel === 'src/inbound-inbox/recall.mjs' ||
      rel === 'src/inbound-inbox/ack.mjs' ||
      rel === 'src/inbound-inbox/enrichment.mjs' ||
      rel === 'src/inbound-inbox/maintenance.mjs',
    reason: 'src/inbound-inbox/storage.mjs must stay below domain modules and the inbox facade',
  },
  {
    from: (rel) => rel.startsWith('src/inbound-inbox/') && rel !== 'src/inbound-inbox/inbox.mjs',
    to: (rel) => rel === 'src/inbound-inbox.mjs' || rel === 'src/inbound-inbox/inbox.mjs',
    reason:
      'src/inbound-inbox/* submodules must not import the facade src/inbound-inbox.mjs or composition root inbox.mjs',
  },
  {
    from: (rel) => rel === 'src/reply/errors.mjs',
    to: () => true,
    reason: 'src/reply/errors.mjs must remain a zero-dependency leaf module',
  },
  {
    from: (rel) => PURE_REPLY_RENDERING_MODULES.has(rel),
    to: (rel) =>
      rel === 'src/config.mjs' ||
      rel.startsWith('src/config/') ||
      rel === 'src/cli-helpers.mjs' ||
      rel === 'src/reply/env-title.mjs' ||
      rel === 'src/reply/delivery.mjs' ||
      rel === 'src/reply-delivery.mjs' ||
      rel === 'src/reply.mjs' ||
      rel === 'src/sdk.mjs',
    reason:
      'Pure src/reply/ rendering modules must not import src/config*, src/cli-helpers.mjs, env-title, or transport modules',
  },
  {
    from: (rel) => rel === 'src/reply/markdown.mjs',
    to: (rel) => rel === 'src/reply/card-builder.mjs',
    reason: 'src/reply/markdown.mjs must remain a one-way dependency below src/reply/card-builder.mjs',
  },
  {
    from: (rel) => rel === 'src/reply/env-title.mjs',
    to: (rel) =>
      rel === 'src/reply/delivery.mjs' ||
      rel === 'src/reply-delivery.mjs' ||
      rel === 'src/reply.mjs' ||
      rel === 'src/cli-helpers.mjs',
    reason: 'src/reply/env-title.mjs must stay a one-way helper below src/reply/delivery.mjs',
  },
  {
    from: (rel) => rel === 'src/reply/delivery.mjs',
    to: (rel) => rel === 'src/reply-delivery.mjs' || rel === 'src/reply.mjs',
    reason: 'src/reply/delivery.mjs must not import the outer facade src/reply-delivery.mjs or src/reply.mjs',
  },
  {
    from: (rel) => rel === 'src/bridge/gating.mjs',
    to: (rel) =>
      rel === 'src/bridge/enrichment.mjs' ||
      rel === 'src/bridge/dispatch.mjs' ||
      rel === 'src/bridge/handler.mjs' ||
      rel === 'src/bridge/sweep.mjs' ||
      rel === 'src/bridge/runtime.mjs' ||
      rel === 'src/bridge.mjs',
    reason: 'src/bridge/gating.mjs must remain a one-way leaf within src/bridge/',
  },
  {
    from: (rel) => rel === 'src/bridge/enrichment.mjs',
    to: (rel) =>
      rel === 'src/bridge/dispatch.mjs' ||
      rel === 'src/bridge/handler.mjs' ||
      rel === 'src/bridge/sweep.mjs' ||
      rel === 'src/bridge/runtime.mjs' ||
      rel === 'src/bridge.mjs',
    reason: 'src/bridge/enrichment.mjs must stay below dispatch, handler, sweep, and runtime',
  },
  {
    from: (rel) => rel === 'src/bridge/dispatch.mjs',
    to: (rel) =>
      rel === 'src/bridge/handler.mjs' ||
      rel === 'src/bridge/sweep.mjs' ||
      rel === 'src/bridge/runtime.mjs' ||
      rel === 'src/bridge.mjs',
    reason: 'src/bridge/dispatch.mjs must stay below handler, sweep, and runtime',
  },
  {
    from: (rel) => rel === 'src/bridge/handler.mjs',
    to: (rel) => rel === 'src/bridge/sweep.mjs' || rel === 'src/bridge/runtime.mjs' || rel === 'src/bridge.mjs',
    reason: 'src/bridge/handler.mjs must stay below sweep, runtime, and the src/bridge.mjs facade',
  },
  {
    from: (rel) => rel === 'src/bridge/sweep.mjs',
    to: (rel) => rel === 'src/bridge/handler.mjs' || rel === 'src/bridge/runtime.mjs' || rel === 'src/bridge.mjs',
    reason: 'src/bridge/sweep.mjs must stay independent of handler, runtime, and the src/bridge.mjs facade',
  },
  {
    from: (rel) => rel === 'src/bridge/runtime.mjs',
    to: (rel) => rel === 'src/bridge.mjs',
    reason: 'src/bridge/runtime.mjs must not import the outer facade src/bridge.mjs',
  },
  {
    from: (rel) => rel === 'src/config/env-file.mjs',
    to: (rel) => rel === 'src/config.mjs' || (rel.startsWith('src/config/') && rel !== 'src/config/env-file.mjs'),
    reason: 'src/config/env-file.mjs must remain a one-way leaf within src/config/',
  },
  {
    from: (rel) => rel === 'src/config/redact.mjs',
    to: (rel) => rel === 'src/config.mjs' || (rel.startsWith('src/config/') && rel !== 'src/config/redact.mjs'),
    reason: 'src/config/redact.mjs must remain a one-way leaf within src/config/',
  },
  {
    from: (rel) => rel.startsWith('src/config/'),
    to: (rel) => rel === 'src/config.mjs',
    reason: 'src/config/* submodules must not import the outer facade src/config.mjs',
  },
  {
    from: (rel) => rel === 'src/decision-delivery/shared.mjs',
    to: (rel) =>
      rel === 'src/decision-delivery.mjs' ||
      (rel.startsWith('src/decision-delivery/') && rel !== 'src/decision-delivery/shared.mjs'),
    reason: 'src/decision-delivery/shared.mjs must remain a one-way leaf within src/decision-delivery/',
  },
  {
    from: (rel) => rel.startsWith('src/decision-delivery/'),
    to: (rel) => rel === 'src/decision-delivery.mjs',
    reason: 'src/decision-delivery/* submodules must not import the outer facade src/decision-delivery.mjs',
  },
]);

/**
 * Classify a repo-relative POSIX `.mjs` path into its architectural layer.
 *
 * @param {string} rel
 * @returns {string | null}
 */
export function classifyLayer(rel) {
  if (rel.startsWith('bin/')) return 'bin';
  if (rel.startsWith('scripts/')) return 'scripts';
  if (rel.startsWith('src/internal/')) return 'internal';
  if (rel.startsWith('src/audit/')) return 'leaf';
  if (rel.startsWith('src/hitl-store/')) return 'leaf';
  if (rel.startsWith('src/inbound-inbox/')) return 'leaf';
  if (rel.startsWith('src/security/')) return 'leaf';
  if (rel.startsWith('src/config/')) return 'protocol';
  if (rel.startsWith('src/channels/')) return 'channels';
  if (rel.startsWith('src/adapters/')) return 'adapters';
  if (rel.startsWith('src/templates/')) return 'card-rendering';
  if (PURE_REPLY_RENDERING_MODULES.has(rel)) return 'card-rendering';
  if (rel.startsWith('src/reply/')) return 'delivery';
  if (rel.startsWith('src/bridge/')) return 'delivery';
  if (rel.startsWith('src/decision-delivery/')) return 'delivery';
  if (rel.startsWith('src/mcp/')) return 'mcp';
  return SRC_TOP_LEVEL_LAYERS[rel] ?? null;
}

function walkMjs(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMjs(full));
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

/**
 * Collect both relative module imports and bare package imports from a file.
 * Ignores `node:*` built-in specifiers.
 *
 * @param {string} filePath
 * @param {string} [rootDir]
 * @returns {{ relative: string[], bare: string[] }}
 */
export function collectImports(filePath, rootDir = DEFAULT_ROOT) {
  const text = fs.readFileSync(filePath, 'utf8');
  // Strip block and line comments to avoid matching regex/string snippets in comments.
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const relative = new Set();
  const bare = new Set();
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    for (const match of stripped.matchAll(re)) {
      const specifier = match[1];
      if (!specifier || specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.')) {
        const resolved = path.relative(rootDir, path.resolve(path.dirname(filePath), specifier));
        relative.add(resolved.split(path.sep).join('/'));
      } else if (!specifier.startsWith('/')) {
        bare.add(specifier);
      }
    }
  }
  return {
    relative: [...relative].sort(),
    bare: [...bare].sort(),
  };
}

/**
 * Find all strongly connected components of size > 1 (import cycles).
 *
 * @param {Map<string, string[]>} graph
 * @returns {string[][]}
 */
export function findCycles(graph) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) cycles.push(comp.sort());
    }
  }

  for (const v of graph.keys()) {
    if (!indices.has(v)) strongConnect(v);
  }
  return cycles;
}

/**
 * Find shortest transitive paths (length >= 2) from `start` to any module whose
 * layer is in `forbiddenLayers`.
 *
 * @param {string} start
 * @param {Map<string, string[]>} graph
 * @param {Map<string, string | null>} layers
 * @param {Set<string>} forbiddenLayers
 * @returns {Array<{ target: string, targetLayer: string, path: string[] }>}
 */
function findTransitiveViolations(start, graph, layers, forbiddenLayers) {
  const visited = new Set([start]);
  const parent = new Map();
  const queue = [];
  for (const next of graph.get(start) ?? []) {
    if (!visited.has(next)) {
      visited.add(next);
      parent.set(next, start);
      queue.push({ node: next, depth: 1 });
    }
  }

  const hits = [];
  while (queue.length > 0) {
    const { node, depth } = queue.shift();
    const targetLayer = layers.get(node) ?? classifyLayer(node);
    if (depth >= 2 && targetLayer && forbiddenLayers.has(targetLayer)) {
      const chain = [node];
      let cursor = node;
      while (parent.has(cursor)) {
        cursor = parent.get(cursor);
        chain.push(cursor);
      }
      chain.reverse();
      hits.push({ target: node, targetLayer, path: chain });
      continue;
    }
    for (const next of graph.get(node) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, node);
        queue.push({ node: next, depth: depth + 1 });
      }
    }
  }
  return hits;
}

/**
 * Analyze architecture invariants across `src/`, `bin/`, and `scripts/`.
 *
 * @param {{ rootDir?: string, scanDirs?: readonly string[] }} [options]
 * @returns {{
 *   moduleCount: number,
 *   cycles: string[][],
 *   errors: string[],
 *   graph: Map<string, string[]>,
 *   bareImports: Map<string, string[]>,
 * }}
 */
export function analyzeArchitecture({ rootDir = DEFAULT_ROOT, scanDirs = DEFAULT_SCAN_DIRS } = {}) {
  const files = scanDirs.flatMap((dir) => walkMjs(path.join(rootDir, dir))).sort();
  const graph = new Map();
  const bareImports = new Map();
  const layers = new Map();

  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    const collected = collectImports(file, rootDir);
    graph.set(rel, collected.relative);
    bareImports.set(rel, collected.bare);
    layers.set(rel, classifyLayer(rel));
  }

  const errors = [];

  // 0. Pure reply rendering modules must not import node:fs (or fs).
  const nodeFsImportRe =
    /(?:^|\n)\s*import\s+[\s\S]*?\s+from\s+['"](?:node:)?fs(?:\/promises)?['"]|\bimport\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/;
  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    if (!PURE_REPLY_RENDERING_MODULES.has(rel)) continue;
    const stripped = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (nodeFsImportRe.test(stripped)) {
      errors.push(
        `FORBIDDEN_BUILTIN: ${rel} [card-rendering] -> "node:fs" (pure src/reply/ rendering modules must stay filesystem-free; inject defaultTitle from src/reply/delivery.mjs)`,
      );
    }
  }

  // 1. Ensure every discovered module belongs to an explicit layer.
  for (const [rel, layer] of layers.entries()) {
    if (layer === null) {
      errors.push(
        `UNCLASSIFIED_MODULE: ${rel} has no assigned architecture layer (register it in SRC_TOP_LEVEL_LAYERS in scripts/check-arch.mjs)`,
      );
    }
  }

  // 2. Zero circular dependencies.
  const cycles = findCycles(graph);
  for (const cycle of cycles) {
    errors.push(`CIRCULAR_DEPENDENCY: ${cycle.join(' <-> ')}`);
  }

  // 3. Bare package import guard (e.g. direct @larksuiteoapi/node-sdk imports).
  for (const [from, pkgs] of bareImports.entries()) {
    const fromLayer = layers.get(from) ?? 'unclassified';
    for (const pkg of pkgs) {
      const allowedFiles = BARE_PACKAGE_ALLOWLIST.get(pkg);
      if (!allowedFiles || !allowedFiles.has(from)) {
        const alternative =
          pkg === '@larksuiteoapi/node-sdk'
            ? 'route IM transport through src/channels/ (or src/sdk.mjs for allowlisted entrypoints)'
            : 'use Node >= 22 built-in modules (node:*) with zero new runtime dependencies';
        errors.push(`BARE_PACKAGE_VIOLATION: ${from} [${fromLayer}] -> "${pkg}" (${alternative})`);
      }
    }
  }

  // 4. Direct layer-matrix, SDK ratchet, and fine-grained intra-layer rules.
  for (const [from, tos] of graph.entries()) {
    const fromLayer = layers.get(from);
    const allowedTargets = fromLayer ? ALLOWED_LAYER_DEPS[fromLayer] : null;
    for (const to of tos) {
      const toLayer = layers.get(to) ?? classifyLayer(to);

      // Ratcheted allowlist for direct src/sdk.mjs imports. An allowlisted
      // edge is the narrow exception to both the SDK boundary guard and the
      // layer matrix (e.g. `src/channels/feishu-runtime.mjs` bootstraps the SDK
      // client for channel adapters without pulling SDK construction into the
      // pure adapter module).
      const allowlistedSdkImport = to === 'src/sdk.mjs' && SDK_DIRECT_IMPORT_ALLOWLIST.has(from);
      if (to === 'src/sdk.mjs' && !allowlistedSdkImport) {
        errors.push(
          `SDK_BOUNDARY_VIOLATION: ${from} [${fromLayer ?? 'unclassified'}] -> ${to} [sdk] (new direct src/sdk.mjs imports are forbidden; use src/channels/ adapters instead)`,
        );
      } else if (!allowlistedSdkImport && fromLayer && toLayer && allowedTargets && !allowedTargets.includes(toLayer)) {
        const alternative = LAYER_ALTERNATIVES[fromLayer] ?? 'respect one-way layer boundaries';
        errors.push(`LAYER_VIOLATION: ${from} [${fromLayer}] -> ${to} [${toLayer}] (permitted: ${alternative})`);
      }

      for (const rule of FINE_GRAINED_RULES) {
        if (rule.from(from) && rule.to(to)) {
          errors.push(`FORBIDDEN_EDGE: ${from} -> ${to} (${rule.reason})`);
        }
      }
    }
  }

  // 5. Transitive-dependency checks for forbidden target layers.
  for (const [from, fromLayer] of layers.entries()) {
    if (!fromLayer) continue;
    const forbidden = FORBIDDEN_TRANSITIVE_LAYERS[fromLayer];
    if (!forbidden || forbidden.length === 0) continue;
    const hits = findTransitiveViolations(from, graph, layers, new Set(forbidden));
    for (const hit of hits) {
      const alternative = LAYER_ALTERNATIVES[fromLayer] ?? 'respect one-way layer boundaries';
      errors.push(
        `TRANSITIVE_LAYER_VIOLATION: ${from} [${fromLayer}] -> ${hit.target} [${hit.targetLayer}] via ${hit.path.join(' -> ')} (permitted: ${alternative})`,
      );
    }
  }

  return {
    moduleCount: graph.size,
    cycles,
    errors,
    graph,
    bareImports,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  const result = analyzeArchitecture();
  if (result.errors.length > 0) {
    console.error(`check:arch FAILED (${result.errors.length} violation(s)):`);
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`check:arch: OK (${result.moduleCount} modules, 0 cycles, 0 layering violations)`);
}
