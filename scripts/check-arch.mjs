#!/usr/bin/env node
/**
 * Zero-dependency architecture & layering boundary guard.
 *
 * Enforces:
 *   1. Zero circular dependencies across `src/**\/*.mjs` (static + dynamic).
 *   2. Explicit one-way layering rules so cross-IM / cross-Agent changes
 *      cannot reintroduce reverse coupling.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');

const FORBIDDEN_EDGES = [
  {
    from: (rel) => rel.startsWith('src/templates/'),
    to: (rel) => rel === 'src/hitl-store.mjs',
    reason: 'Templates must import redaction helpers from src/security/redact.mjs, not src/hitl-store.mjs',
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
    to: (rel) => rel === 'src/hitl-store.mjs' || rel.startsWith('src/channels/'),
    reason: 'src/security/* must stay a stateless leaf with no store or channel dependencies',
  },
  {
    from: (rel) => rel === 'src/hitl-protocol.mjs',
    to: (rel) => rel === 'src/hitl-card.mjs',
    reason: 'HITL protocol layer must not depend on Feishu card rendering',
  },
  {
    from: (rel) => rel === 'src/table-card.mjs',
    to: (rel) => rel === 'src/hitl-card.mjs',
    reason: 'src/table-card.mjs must import shared helpers from src/card-primitives.mjs',
  },
  {
    from: (rel) => rel === 'src/adapters/webhook.mjs',
    to: (rel) => rel === 'src/cli-meta.mjs' || rel === 'src/config.mjs',
    reason: 'src/adapters/webhook.mjs must use cached src/pkg-meta.mjs, not cli-meta/config',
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
    to: (rel) => rel === 'src/config.mjs',
    reason: 'src/pkg-meta.mjs must remain a zero-dependency leaf',
  },
  {
    from: (rel) => rel === 'src/card-primitives.mjs',
    to: (rel) => rel === 'src/hitl-protocol.mjs' || rel === 'src/hitl-card.mjs' || rel === 'src/table-card.mjs',
    reason: 'src/card-primitives.mjs must remain a stateless leaf',
  },
  {
    from: (rel) => rel.startsWith('src/channels/'),
    to: (rel) =>
      rel === 'src/reply.mjs' ||
      rel === 'src/reply-cli.mjs' ||
      rel === 'src/decision-send.mjs' ||
      rel === 'src/decision-send-cli.mjs',
    reason:
      'Channel adapters must import extracted delivery modules, not CLI modules src/reply*.mjs or src/decision-send*.mjs',
  },
  {
    from: (rel) => rel.startsWith('src/mcp/handlers/'),
    to: (rel) => rel === 'src/sdk.mjs' || rel === 'src/channels/feishu.mjs',
    reason:
      'MCP handlers must resolve channels via ctx / createChannelRegistry, not import src/sdk.mjs or src/channels/feishu.mjs directly',
  },
  {
    from: (rel) => rel === 'src/config.mjs',
    to: (rel) => rel === 'src/adapters/webhook.mjs' || rel === 'src/media.mjs' || rel === 'src/sdk.mjs',
    reason:
      'src/config.mjs must import shared defaults from src/internal/defaults.mjs, not adapter, media, or SDK modules',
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
    from: (rel) => rel.startsWith('src/internal/'),
    to: (rel) => rel.startsWith('src/'),
    reason: 'src/internal/* modules must remain zero-dependency leaves with no internal src/ imports',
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
];

function walkMjs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMjs(full));
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function collectRelativeImports(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  // Strip block and line comments to avoid matching regex/string snippets in comments.
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const targets = new Set();
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  const dynamicRe = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    for (const match of stripped.matchAll(re)) {
      const resolved = path.relative(ROOT, path.resolve(path.dirname(filePath), match[1]));
      targets.add(resolved.split(path.sep).join('/'));
    }
  }
  return [...targets];
}

function findCycles(graph) {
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

const files = walkMjs(SRC_DIR);
const graph = new Map();
for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  graph.set(rel, collectRelativeImports(file));
}

const errors = [];
const cycles = findCycles(graph);
for (const cycle of cycles) {
  errors.push(`CIRCULAR_DEPENDENCY: ${cycle.join(' <-> ')}`);
}

for (const [from, tos] of graph.entries()) {
  for (const to of tos) {
    for (const rule of FORBIDDEN_EDGES) {
      if (rule.from(from) && rule.to(to)) {
        errors.push(`FORBIDDEN_EDGE: ${from} -> ${to} (${rule.reason})`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`check:arch FAILED (${errors.length} violation(s)):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`check:arch: OK (${graph.size} modules, 0 cycles, 0 layering violations)`);
