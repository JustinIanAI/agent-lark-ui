import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BLOCKS_SCHEMA,
  BLOCK_TYPES,
  BlocksValidationError,
  FEISHU_CARD_V2_PROFILE,
  PR_REVIEW_MINIMAL_EXAMPLE,
  aggregateReviewRounds,
  buildExternalTemplate,
  compilePrReviewInput,
  compileTemplate,
  compileTemplateAsync,
  composeBlockSurface,
  composeBlockSurfaceSync,
  composeDecisionSurface,
  composeDecisionSurfaceSync,
  renderBlocksToElements,
  renderReviewRoundMatrix,
  validateBlocks,
} from '../src/index.mjs';
import { compilePrReviewInputAsync } from '../src/templates/pr-review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('architectural seam: src/ui-composer.mjs has zero imports from src/templates/', () => {
  const source = readSource('src/ui-composer.mjs');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/from\s+['"]\.\/templates\//.test(stripped), false);
  assert.equal(/import\s*\(\s*['"]\.\/templates\//.test(stripped), false);
});

test('architectural seam: src/templates/base-template.mjs has no useDecisionSurfaceComposer flag or branches', () => {
  const source = readSource('src/templates/base-template.mjs');
  assert.equal(source.includes('useDecisionSurfaceComposer'), false);
  assert.equal(source.includes('composeDecisionSurface'), false);
});

test('architectural seam: src/blocks.mjs delegates review & guarded orchestration and drops interpolateRawBlock', () => {
  const source = readSource('src/blocks.mjs');
  assert.equal(source.includes('function interpolateRawBlock'), false);
  assert.equal(source.includes('interpolateRawBlock'), false);
  const cardBudgetImports = source.match(/from\s+['"]\.\/card-budget\.mjs['"]/g) ?? [];
  assert.ok(
    cardBudgetImports.length <= 1,
    `expected at most 1 card-budget.mjs import, got ${cardBudgetImports.length}`,
  );
  assert.equal(source.includes("from './review-blocks.mjs'"), true);
  assert.equal(source.includes("from './blocks-guarded.mjs'"), true);
  assert.equal(source.includes('Only seven block types are accepted'), false);
  const lineCount = source.split('\n').length;
  assert.ok(lineCount <= 1270, `expected src/blocks.mjs to shrink by at least 500 lines (got ${lineCount} lines)`);
});

test('architectural seam: scripts/check-arch.mjs blocks ui-composer.mjs and blocks.mjs from importing src/templates/*', () => {
  const source = readSource('scripts/check-arch.mjs');
  assert.equal(source.includes("rel === 'src/ui-composer.mjs'"), true);
  assert.equal(source.includes("rel === 'src/blocks.mjs'"), true);
  assert.equal(source.includes("rel.startsWith('src/templates/')"), true);
});

test('regression: PrReviewTemplate Card 2.0 output is identical across sync, async, and layoutHints', async () => {
  const input = {
    ...PR_REVIEW_MINIMAL_EXAMPLE,
    review: {
      status: 'approved',
      reviewer: 'codex',
      summary: 'Looks good to merge.',
      url: 'https://github.com/acme/service/pull/42#pullrequestreview-1',
    },
    checks: [{ name: 'unit', status: 'passed', detail: '2187 tests' }],
    risks: ['Monitor rollout metrics'],
    diff_summary: 'Modified src/ui-composer.mjs and src/blocks.mjs',
    review_rounds: [
      {
        round: 1,
        verdict: 'approved',
        p0: 0,
        p1: 1,
        p2: 2,
        resolved: { p0: 0, p1: 1, p2: 1 },
        url: 'https://github.com/acme/service/pull/42#discussion_r1',
      },
    ],
  };

  for (const layoutHint of ['compact', 'executive', 'detailed']) {
    const syncDirect = compilePrReviewInput(input, { layoutHint });
    const syncRegistry = compileTemplate('pr-review', input, { layoutHint });
    const asyncDirect = await compilePrReviewInputAsync(input, { layoutHint });
    const asyncRegistry = await compileTemplateAsync('pr-review', input, { layoutHint });

    assert.equal(syncDirect.ok, true);
    assert.deepEqual(syncRegistry, syncDirect);
    assert.deepEqual(asyncDirect, syncDirect);
    assert.deepEqual(asyncRegistry, syncDirect);
    assert.equal(syncDirect.card.schema, '2.0');
    assert.equal(syncDirect.blocks[syncDirect.blocks.length - 1].type, 'actions');
  }
});

test('regression: external template structured block interpolation works after moving interpolateRawBlock', () => {
  const definition = {
    template_schema_version: '1.0',
    template: 'ext-seam-check',
    version: '1.0',
    description: 'External template verifying structured block interpolation',
    kind: 'approval',
    title_template: 'Seam Check {{owner}}',
    summary_template: '{{summary_text}}',
    fields: [
      { name: 'summary_text', type: 'string', required: true },
      { name: 'owner', type: 'string', required: true, single_line: true },
      { name: 'key_files', type: 'string_list', required: false },
    ],
    blocks: [
      { type: 'summary', markdown: '{{summary_text}}' },
      {
        type: 'metric_row',
        when_field: 'key_files',
        items: [
          { label: 'Owner', value: '{{owner}}' },
          { label: 'Files', value: '{{key_files}}' },
        ],
      },
    ],
    minimal_example: {
      request_id: 'req_ext_seam_example',
      source_bot: 'qa-bot',
      summary_text: 'Example summary',
      owner: 'alice',
    },
  };

  const built = buildExternalTemplate(definition);
  const compiled = built.compile({
    request_id: 'req_ext_seam_1',
    source_bot: 'qa-bot',
    summary_text: 'Interpolation still works',
    owner: 'alice',
    key_files: ['src/blocks.mjs', 'src/review-blocks.mjs'],
  });

  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  assert.equal(compiled.card.schema, '2.0');
  const metricBlock = compiled.blocks.find((block) => block.type === 'metric_row');
  assert.ok(metricBlock);
  assert.equal(metricBlock.items[0].value, 'alice');
  assert.equal(metricBlock.items[1].value.includes('src/blocks.mjs'), true);
  assert.equal(metricBlock.items[1].value.includes('src/review-blocks.mjs'), true);
});

test('regression: public barrel exports in src/index.mjs remain intact and functional', async () => {
  assert.equal(BLOCK_TYPES.length, 12);
  assert.equal(typeof BLOCKS_SCHEMA, 'object');
  assert.equal(typeof BlocksValidationError, 'function');
  assert.equal(typeof validateBlocks, 'function');
  assert.equal(typeof renderBlocksToElements, 'function');
  assert.equal(typeof aggregateReviewRounds, 'function');
  assert.equal(typeof renderReviewRoundMatrix, 'function');
  assert.equal(typeof composeBlockSurface, 'function');
  assert.equal(typeof composeBlockSurfaceSync, 'function');
  assert.equal(typeof composeDecisionSurface, 'function');
  assert.equal(typeof composeDecisionSurfaceSync, 'function');

  const rounds = [
    {
      round: 1,
      verdict: 'changes_requested',
      p0: 1,
      p1: 1,
      p2: 0,
      resolved: { p0: 1, p1: 0, p2: 0 },
      url: 'https://github.com/acme/service/pull/7#discussion_r1',
    },
  ];
  const agg = aggregateReviewRounds(rounds);
  assert.equal(agg.roundCount, 1);
  assert.equal(agg.remaining.p1, 1);

  const elements = renderReviewRoundMatrix({ type: 'review_round_matrix', rounds }, FEISHU_CARD_V2_PROFILE);
  assert.ok(elements.length >= 2);

  const prepared = {
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Verify public barrel',
      url: 'https://github.com/acme/service/pull/7',
      headSha: 'abcdef1234567890',
    },
    verdictSummary: 'Ready to merge.',
    ciStatus: { state: 'passed', summary: 'All checks passed.' },
    review: null,
    checks: [],
    risks: [],
    request: {
      request_id: 'req_barrel_1',
      source_bot: 'pr-reviewer',
      kind: 'approval',
      title: 'acme/service#7: Verify public barrel',
      summary: 'Ready to merge.',
      options: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'hold', label: 'Hold', style: 'danger' },
      ],
      allow_input: false,
    },
  };
  const syncSurface = composeDecisionSurfaceSync(prepared);
  const asyncSurface = await composeDecisionSurface(prepared);
  assert.deepEqual(asyncSurface, syncSurface);
  assert.equal(syncSurface.source, 'core');
  assert.deepEqual(syncSurface.warnings, []);
});
