import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BLOCK_TYPES,
  DEFAULT_PR_REVIEW_OPTIONS,
  PR_REVIEW_MINIMAL_EXAMPLE,
  prReviewTemplate,
  TemplateValidationError,
  assertValidTemplateInput,
  compilePrReviewInput,
  getPrReviewSchema,
  prReviewHeaderTemplate,
  validateTemplateInput,
} from '../src/index.mjs';
import {
  TemplateRegistryError,
  compileTemplate,
  createTemplateCatalog,
  getTemplate,
  listTemplates,
  registerTemplate,
} from '../src/templates/index.mjs';
import { compilePrReviewInputAsync } from '../src/templates/pr-review.mjs';
import { registerComposerAdapter } from '../src/ui-composer.mjs';
import { assertValidDecisionRequest, parseActionValue, validateDecisionRequest } from '../src/hitl-protocol.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) collectByTag(entry, tag, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.tag === tag) out.push(node);
  for (const value of Object.values(node)) collectByTag(value, tag, out);
  return out;
}

function baseInput(overrides = {}) {
  return {
    request_id: 'req_pr_test_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：已修复竞态，测试通过。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

test('template registry exposes built-in pr-review and supports custom templates', () => {
  assert.deepEqual(listTemplates(), ['contract-change', 'execution-blocked', 'info-request', 'pr-review', 'release-approval', 'resource-coordination', 'risk-authorization', 'tech-decision']);
  assert.equal(getTemplate('pr-review').name, prReviewTemplate.name);
  assert.notEqual(getTemplate('pr-review').compile, prReviewTemplate.compile);
  assert.equal(Object.isFrozen(getTemplate('pr-review').compile), true);
  assert.equal(getTemplate('pr-review').compile(baseInput()).ok, true);
  assert.equal(getTemplate('missing'), null);
  assert.equal(getTemplate(null), null);

  const customDef = {
    name: 'custom-demo-card',
    version: '0.1',
    compile(input) {
      return { ok: true, template: 'custom-demo-card', input };
    },
    getSchema() {
      return { template: 'custom-demo-card', schema_version: '0.1' };
    },
  };
  const registered = registerTemplate(customDef);
  assert.equal(registered.name, 'custom-demo-card');
  assert.equal(getTemplate('custom-demo-card').compile({ a: 1 }).input.a, 1);
  assert.ok(listTemplates().includes('custom-demo-card'));
  assert.throws(
    () => registerTemplate(customDef),
    TemplateRegistryError,
  );
  assert.throws(() => registerTemplate(null), TemplateRegistryError);
  assert.throws(
    () => registerTemplate({ name: 'Bad Name', compile() {} }),
    TemplateRegistryError,
  );
  assert.throws(
    () => registerTemplate({ name: 'no-compile' }),
    TemplateRegistryError,
  );

  const unknown = compileTemplate('nope', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_TEMPLATE');
  assert.equal(compileTemplate('pr-review', baseInput()).ok, true);
});

test('pr-review schema is self-describing and its minimal example compiles', () => {
  const schema = getPrReviewSchema();
  assert.deepEqual(Object.keys(schema).sort(), [
    'json_schema',
    'minimal_example',
    'schema_version',
    'template',
  ]);
  assert.equal(schema.template, 'pr-review');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(schema.json_schema.type, 'object');
  assert.equal(schema.json_schema.properties.pr.type, 'object');
  assert.deepEqual(schema.minimal_example, PR_REVIEW_MINIMAL_EXAMPLE);

  const validated = validateTemplateInput(schema.minimal_example);
  assert.deepEqual(validated, {
    ok: true,
    template: 'pr-review',
    schema_version: '1.0',
  });

  const compiled = compilePrReviewInput(schema.minimal_example);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'pr-review');
  assert.equal(compiled.request.kind, 'approval');
  assert.equal(compiled.request.allow_input, false);
  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.header.template, 'green');

  // getSchema returns a defensive copy.
  schema.json_schema.title = 'mutated';
  schema.minimal_example.request_id = 'mutated';
  assert.notEqual(getPrReviewSchema().json_schema.title, 'mutated');
  assert.notEqual(
    getPrReviewSchema().minimal_example.request_id,
    'mutated',
  );
});

test('missing required evidence returns structured self-healing JSON', () => {
  const result = compilePrReviewInput({});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(result.template, 'pr-review');
  assert.ok(Array.isArray(result.missing));
  const fields = result.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'pr',
    'verdict_summary',
    'ci_status',
  ]) {
    assert.ok(fields.includes(field), `missing ${field}`);
  }
  for (const entry of result.missing) {
    assert.deepEqual(Object.keys(entry).sort(), ['field', 'hint', 'why']);
    assert.ok(entry.why.length > 0);
    assert.ok(entry.hint.length > 0);
  }

  const partial = compilePrReviewInput(
    baseInput({
      pr: {
        repo: 'acme/service',
        number: 0,
        title: '',
        url: 'ftp://example.com/pr/7',
        head_sha: 'xyz',
      },
      ci_status: { state: 'green', summary: '' },
    }),
  );
  assert.equal(partial.ok, false);
  assert.equal(partial.code, 'MISSING_REQUIRED_EVIDENCE');
  const partialFields = partial.missing.map((entry) => entry.field);
  for (const field of [
    'pr.number',
    'pr.title',
    'pr.url',
    'pr.head_sha',
    'ci_status.state',
    'ci_status.summary',
  ]) {
    assert.ok(partialFields.includes(field), `missing ${field}`);
  }

  assert.throws(
    () => assertValidTemplateInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.equal(error.template, 'pr-review');
      assert.ok(error.missing.length >= 4);
      return true;
    },
  );
});

test('source_agent is accepted as an alias mapped to source_bot, and validation does not mutate input', () => {
  const input = baseInput();
  delete input.source_bot;
  input.source_agent = 'codex-reviewer';
  const snapshot = JSON.stringify(input);
  const compiled = compilePrReviewInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.request.source_bot, 'codex-reviewer');
  assert.equal(JSON.stringify(input), snapshot);
});

test('minimal input compiles to blocks[], normalized DecisionRequest and Card 2.0', () => {
  const compiled = compilePrReviewInput(baseInput());
  assert.equal(compiled.ok, true);
  assert.ok(Array.isArray(compiled.blocks));
  assert.deepEqual(
    compiled.blocks.map((block) => block.type),
    ['summary', 'callout', 'actions'],
  );
  for (const block of compiled.blocks) {
    assert.ok(BLOCK_TYPES.includes(block.type));
  }

  const request = compiled.request;
  assert.doesNotThrow(() => assertValidDecisionRequest(request));
  assert.equal(request.kind, 'approval');
  assert.deepEqual(
    request.options.map((option) => option.id),
    ['approve_merge', 'hold'],
  );
  assert.deepEqual(
    request.options,
    DEFAULT_PR_REVIEW_OPTIONS.map((option) => ({ ...option })),
  );
  assert.equal(request.allow_input, false);
  assert.equal(request.title, 'acme/service#7: Fix race condition');
  assert.equal(request.summary, '建议合并：已修复竞态，测试通过。');
  assert.equal(request.images.length, 0);
  assert.equal(request.tables.length, 0);

  const card = compiled.card;
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.config, { width_mode: 'fill', update_multi: true });
  assert.equal(card.header.template, 'green');
  assert.match(card.header.title.content, /pr-reviewer/);
  assert.match(card.header.title.content, /acme\/service#7/);

  // Default approval path: one-click buttons, no remark form, every button
  // carries a Card 2.0 callback behavior value.
  assert.equal(collectByTag(card, 'form').length, 0);
  assert.equal(collectByTag(card, 'input').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(
    buttons.map((button) => button.behaviors[0].value.choice_id),
    ['approve_merge', 'hold'],
  );
  for (const button of buttons) {
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
    const parsed = parseActionValue(button.behaviors[0].value);
    assert.equal(parsed.protocol, 'agent_hitl_v1');
    assert.equal(parsed.request_id, 'req_pr_test_1');
    assert.equal(parsed.source_bot, 'pr-reviewer');
  }

  // The compiled DecisionRequest re-validates cleanly through agent_hitl_v1.
  const ok = validateDecisionRequest(request);
  assert.equal(ok.ok, true);
});

test('optional evidence slots render via summary/table/callout/collapsible blocks', () => {
  const compiled = compilePrReviewInput(
    baseInput({
      review: {
        status: 'approved',
        reviewer: 'codex',
        summary: 'Review 通过。',
        url: 'https://github.com/acme/service/pull/7#review-1',
      },
      checks: [
        { name: 'unit', status: 'passed', detail: '128 tests' },
        { name: 'lint', status: 'passed' },
      ],
      risks: ['需要观察灰度指标', '回滚脚本尚未演练'],
      diff_summary: '- 修改 src/a.mjs',
      evidence_markdown: '### 证据\n\n日志片段',
      images: [{ img_key: 'img_v2_shot_1', alt: '截图' }],
      tables: [
        {
          title: '附加指标',
          columns: [{ name: 'k', display_name: '指标' }],
          rows: [{ k: 'p95' }],
        },
      ],
      allow_input: true,
      urgency: 'warning',
    }),
  );
  assert.equal(compiled.ok, true);
  const types = compiled.blocks.map((block) => block.type);
  assert.deepEqual(types, [
    'summary',
    'callout',
    'callout',
    'table',
    'callout',
    'collapsible',
    'image',
    'table',
    'actions',
  ]);

  const card = compiled.card;
  assert.equal(card.header.template, 'orange');

  // Checks table becomes a Card 2.0 native table via table block.
  const tables = collectByTag(card, 'table');
  assert.equal(tables.length, 2);
  assert.equal(tables[0].columns.length, 3);
  assert.equal(tables[0].rows.length, 2);
  assert.equal(tables[0].rows[1].detail, '');

  // Risks are rendered in a warning callout.
  const markdowns = collectByTag(card, 'markdown');
  const riskCallout = markdowns.find((el) => el.content.includes('风险提示'));
  assert.ok(riskCallout);
  assert.match(riskCallout.content, /⚠️/);
  assert.match(riskCallout.content, /需要观察灰度指标/);

  // Diff/evidence are folded into a collapsed collapsible_panel.
  const panels = collectByTag(card, 'collapsible_panel');
  assert.equal(panels.length, 1);
  assert.equal(panels[0].expanded, false);
  assert.equal(panels[0].header.title.content, '**查看 Diff 摘要 / 完整证据**');
  assert.match(panels[0].elements[0].content, /Diff 摘要/);
  assert.match(panels[0].elements[0].content, /完整证据/);

  // Image and extra table slots render.
  assert.equal(collectByTag(card, 'img').length, 1);
  assert.equal(collectByTag(card, 'img')[0].img_key, 'img_v2_shot_1');

  // Explicit allow_input=true keeps the desktop remark form + behaviors.
  assert.equal(compiled.request.allow_input, true);
  assert.equal(collectByTag(card, 'form').length, 1);
  assert.equal(collectByTag(card, 'input').length, 1);
  for (const button of collectByTag(card, 'button')) {
    assert.equal(button.form_action_type, 'submit');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('header template reflects urgency and CI state', () => {
  const ci = (state) =>
    compilePrReviewInput(
      baseInput({ ci_status: { state, summary: `${state} summary` } }),
    ).card.header.template;
  assert.equal(ci('passed'), 'green');
  assert.equal(ci('pending'), 'orange');
  assert.equal(ci('failed'), 'red');
  assert.equal(ci('unknown'), 'orange');
  assert.equal(
    prReviewHeaderTemplate({ urgency: 'warning', kind: 'approval' }, 'passed'),
    'orange',
  );
  assert.equal(
    prReviewHeaderTemplate({ urgency: 'critical', kind: 'approval' }, 'passed'),
    'red',
  );
  assert.equal(
    prReviewHeaderTemplate({ urgency: 'normal', kind: 'approval' }, 'passed'),
    'green',
  );
  const warningCompiled = compilePrReviewInput(
    baseInput({ urgency: 'warning' }),
  );
  assert.equal(warningCompiled.card.header.template, 'orange');
});

test('custom options follow agent_hitl_v1 rules and invalid input fails closed', () => {
  const custom = compilePrReviewInput(
    baseInput({
      options: [
        { id: 'ship', label: '发布', style: 'primary' },
        { id: 'fix', label: '退回修改', style: 'danger' },
        { id: 'hold', label: '暂缓' },
      ],
    }),
  );
  assert.equal(custom.ok, true);
  assert.deepEqual(
    custom.request.options.map((option) => option.id),
    ['ship', 'fix', 'hold'],
  );
  assert.equal(custom.card.body.elements.some((el) => el.tag === 'button'), true);

  const tooMany = compilePrReviewInput(
    baseInput({
      options: Array.from({ length: 5 }, (_, index) => ({
        id: `opt_${index}`,
        label: `选项 ${index}`,
      })),
    }),
  );
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooMany.missing.some((entry) => entry.field === 'options'));

  const badUnknown = compilePrReviewInput(baseInput({ extra: 'nope' }));
  assert.equal(badUnknown.ok, false);
  assert.equal(badUnknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    badUnknown.errors.some(
      (entry) => entry.field === '$' && entry.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(badUnknown).includes('extra'), false);

  const badChecks = compilePrReviewInput(baseInput({ checks: 'nope' }));
  assert.equal(badChecks.ok, false);
  assert.equal(badChecks.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(badChecks.errors.some((entry) => entry.field === 'checks'));

  const badReview = compilePrReviewInput(
    baseInput({ review: { status: 'lgtm' } }),
  );
  assert.equal(badReview.ok, false);
  assert.ok(badReview.errors.some((entry) => entry.field === 'review.status'));

  const badImages = compilePrReviewInput(
    baseInput({ images: [{ img_key: 'not-img' }] }),
  );
  assert.equal(badImages.ok, false);
  assert.ok(badImages.errors.some((entry) => entry.field === 'images[0].img_key'));

  const control = compilePrReviewInput(
    baseInput({ verdict_summary: 'bad\u0000summary' }),
  );
  assert.equal(control.ok, false);
  assert.equal(control.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(control.missing.some((entry) => entry.field === 'verdict_summary'));
});

test('examples/pr-review-request.json compiles end-to-end', () => {
  const example = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'examples', 'pr-review-request.json'), 'utf8'),
  );
  const compiled = compilePrReviewInput(example);
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  assert.equal(compiled.request.request_id, example.request_id);
  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.header.template, 'green');

  const panels = collectByTag(compiled.card, 'collapsible_panel');
  assert.equal(panels.length, 1);
  assert.equal(panels[0].expanded, false);
  assert.equal(collectByTag(compiled.card, 'table').length, 1);
  assert.equal(collectByTag(compiled.card, 'button').length, 2);
  assert.equal(collectByTag(compiled.card, 'form').length, 0);
  const markdown = collectByTag(compiled.card, 'markdown')
    .map((el) => el.content)
    .join('\n');
  assert.match(markdown, /风险提示/);
  assert.match(markdown, /CI 状态 · passed/);
  assert.match(markdown, /Review · approved/);
});

// ---------------------------------------------------------------------------
// S2-T3 (Slice 2): UX-006 review_bug_matrix + review_links integration
// ---------------------------------------------------------------------------

test('S2-T3: review_bug_matrix compiles with auto-summed total column and total row', () => {
  const compiled = compilePrReviewInput(
    baseInput({
      review_bug_matrix: {
        categories: [
          { category: '内存泄漏', p0: 1, p1: 2, p2: 3 },
          { category: '竞态条件', p0: 0, p1: 1, p2: 4 },
        ],
      },
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  assert.ok(compiled.blocks.some((block) => block.type === 'review_bug_matrix'));

  const tables = collectByTag(compiled.card, 'table');
  assert.equal(tables.length, 1);
  const table = tables[0];
  assert.equal(table.columns.length, 5);
  assert.equal(table.columns[4].name, 'total');
  assert.equal(table.columns[4].display_name, '合计');
  // Auto-summed total column: derived from the validated cells.
  assert.deepEqual(
    table.rows.map((row) => row.total),
    [6, 5, 11],
  );
  // Auto-summed total row: sums per severity, never caller-supplied.
  const totalRow = table.rows[table.rows.length - 1];
  assert.equal(totalRow.category, '合计');
  assert.equal(totalRow.p0, 1);
  assert.equal(totalRow.p1, 3);
  assert.equal(totalRow.p2, 7);
  assert.equal(totalRow.total, 11);
});

test('S2-T3: review_links render clickable safe-protocol links; javascript: is dropped with a warning', () => {
  const compiled = compilePrReviewInput(
    baseInput({
      review_bug_matrix: {
        categories: [{ category: '内存泄漏', p0: 1, p1: 0, p2: 0 }],
      },
      review_links: [
        { label: 'R1', url: 'https://github.com/acme/service/pull/7#review-1' },
        { label: 'R2-unsafe', url: 'javascript:alert(1)' },
      ],
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  const cardJson = JSON.stringify(compiled.card);
  assert.ok(cardJson.includes('https://github.com/acme/service/pull/7#review-1'));
  assert.equal(cardJson.includes('javascript:'), false, 'unsafe scheme never renders');
  assert.equal(cardJson.includes('alert(1)'), false, 'unsafe payload never renders');
  assert.ok(cardJson.includes('R1'));
  assert.ok(cardJson.includes('R2-unsafe'), 'label preserved when URL is rejected');

  const warnings = compiled.warnings ?? [];
  assert.ok(
    warnings.some((entry) => entry.code === 'UNSAFE_CELL_LINK_REJECTED' || entry.code === 'UNSAFE_REVIEW_LINK_REJECTED'),
    `expected a structured link rejection warning, got ${JSON.stringify(warnings)}`,
  );
});

test('S2-T3: absent review_bug_matrix / review_links keeps the compile byte-identical', () => {
  const plain = compilePrReviewInput(baseInput());
  const withEmpty = compilePrReviewInput(
    baseInput({
      review_bug_matrix: { categories: [] },
      review_links: [],
    }),
  );
  assert.equal(withEmpty.ok, true);
  assert.deepEqual(
    withEmpty.blocks.map((block) => block.type),
    plain.blocks.map((block) => block.type),
  );
  assert.deepEqual(withEmpty.blocks, plain.blocks);
  assert.equal(JSON.stringify(withEmpty.card), JSON.stringify(plain.card));
});

test('S2-T3: malformed matrix evidence fails closed through the structured errors report', () => {
  const negative = compilePrReviewInput(
    baseInput({ review_bug_matrix: { categories: [{ category: 'x', p0: -1, p1: 0, p2: 0 }] } }),
  );
  assert.equal(negative.ok, false);
  assert.ok(negative.errors.some((entry) => entry.field === 'review_bug_matrix'));

  const tooMany = compilePrReviewInput(
    baseInput({
      review_bug_matrix: {
        categories: Array.from({ length: 13 }, (_, index) => ({
          category: `c${index}`,
          p0: 0,
          p1: 0,
          p2: 0,
        })),
      },
    }),
  );
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some((entry) => entry.field === 'review_bug_matrix'));

  const unknown = compilePrReviewInput(
    baseInput({ review_bug_matrix: { categories: [{ category: 'x', p0: 0, p1: 0, p2: 0, extra: 1 }] } }),
  );
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((entry) => entry.field === 'review_bug_matrix'));
});

test('S2-T3: PR_REVIEW_JSON_SCHEMA gains exactly the two optional properties (layout_hint is NOT among them)', async () => {
  // Import the schema directly from the template module (barrel re-export is
  // asserted in the skill-drift test).
  const schemaModule = await import('../src/templates/pr-review.mjs');
  const properties = Object.keys(schemaModule.PR_REVIEW_JSON_SCHEMA.properties).sort();
  assert.deepEqual(properties, [
    'allow_input',
    'change_highlights',
    'checks',
    'ci_status',
    'diff_summary',
    'evidence_markdown',
    'expires_at',
    'goal_id',
    'images',
    'item_id',
    'options',
    'plan_summary',
    'pr',
    'request_id',
    'review',
    'review_bug_matrix',
    'review_links',
    'review_rounds',
    'risks',
    'source_agent',
    'source_bot',
    'tables',
    'urgency',
    'verdict_summary',
  ]);
  assert.equal(schemaModule.PR_REVIEW_JSON_SCHEMA.required.includes('review_bug_matrix'), false);
  assert.equal(schemaModule.PR_REVIEW_JSON_SCHEMA.required.includes('review_links'), false);
  assert.equal('layout_hint' in schemaModule.PR_REVIEW_JSON_SCHEMA.properties, false);
  assert.equal('layout_hint' in schemaModule.PR_REVIEW_JSON_SCHEMA.required, false);
});

test('S2-T3: layout_hint arrives via the compile context, not the input JSON', () => {
  const input = baseInput();
  const compact = compilePrReviewInput(input, { layoutHint: 'compact' });
  assert.equal(compact.ok, true, JSON.stringify(compact));
  assert.deepEqual(
    compact.blocks.map((block) => block.type),
    ['summary', 'actions'],
    'compact folds the CI callout away (ADR-CU-007 rule table)',
  );

  const detailed = compilePrReviewInput(input, { layoutHint: 'detailed' });
  assert.deepEqual(
    detailed.blocks.map((block) => block.type),
    ['summary', 'callout', 'actions'],
  );

  const executive = compilePrReviewInput(input, { layoutHint: 'executive' });
  assert.deepEqual(
    executive.blocks.map((block) => block.type),
    ['summary', 'callout', 'actions'],
  );

  // The input JSON itself stays unchanged — layout_hint never enters it.
  assert.equal('layout_hint' in input, false);
  const withHintAsInput = compilePrReviewInput({ ...input, layout_hint: 'compact' });
  assert.equal(withHintAsInput.ok, false);
  assert.ok(
    withHintAsInput.errors.some((entry) => entry.field === '$' && entry.code === 'UNKNOWN_FIELD'),
  );
});

test('S2-T3: default guard activation — an over-budget input comes back fitting without an opt-in flag', async () => {
  // Every slot is individually legal (within its own limit) but together the
  // card exceeds the profile byte budget — exercising the DEFAULT guard path.
  const mkTable = (index) => ({
    title: `表 ${index}`,
    columns: [{ name: 'a', display_name: 'A' }],
    rows: [{ a: 'r'.repeat(200) }],
  });
  const overBudget = baseInput({
    diff_summary: 'z'.repeat(20_000),
    evidence_markdown: 'z'.repeat(20_000),
    risks: Array.from({ length: 20 }, (_, index) => `风险 ${'w'.repeat(300)}`),
    checks: Array.from({ length: 50 }, (_, index) => ({
      name: `c${index}`,
      status: 'passed',
      detail: 'd'.repeat(400),
    })),
    review: { status: 'approved', reviewer: 'alice', summary: 's'.repeat(2000) },
    tables: Array.from({ length: 3 }, mkTable),
    images: Array.from({ length: 5 }, (_, index) => ({
      img_key: `img_v2_${index}`,
      alt: `alt${index}`,
    })),
  });
  const compiled = compilePrReviewInput(overBudget);
  assert.equal(compiled.ok, true, JSON.stringify(compiled).slice(0, 500));
  const { fitsCardBudget } = await import('../src/card-budget.mjs');
  const { FEISHU_CARD_V2_PROFILE } = await import('../src/im-capability.mjs');
  assert.equal(
    fitsCardBudget(compiled.card, FEISHU_CARD_V2_PROFILE),
    true,
    'default path must fit or warn, never emit silently over budget',
  );

  const raw = compilePrReviewInput(overBudget, { applyBudgetGuard: false });
  assert.equal(raw.ok, true);
  assert.equal(
    fitsCardBudget(raw.card, FEISHU_CARD_V2_PROFILE),
    false,
    'debug path returns the raw over-budget card',
  );
});

test('S2-T4: fair-share risk preservation — large risks keep every risk item visible', async () => {
  // A single huge risk item must not starve later risk items: when the
  // combined risk text is large, each item is capped to a fair share of a
  // safe markdown budget (prefix preserved, ellipsis, surrogate-safe) so all
  // risk items remain visible before the budget guard runs.
  const risks = Array.from({ length: 20 }, (_, index) => {
    const prefix = String(index).padStart(2, '0');
    // Emoji cut boundary can land mid-surrogate-pair — the cap must stay
    // pair-safe (zero unpaired UTF-16 surrogates, zero U+FFFD).
    const body = index % 2 === 0 ? '😀'.repeat(600) : 'r'.repeat(1996);
    return `${prefix}:${body}`;
  });
  const compiled = compilePrReviewInput(baseInput({ risks }));
  assert.equal(compiled.ok, true, JSON.stringify(compiled).slice(0, 500));

  const riskText = collectByTag(compiled.card, 'markdown')
    .map((element) => element.content)
    .join('\n');
  for (let index = 0; index < 20; index += 1) {
    const prefix = String(index).padStart(2, '0');
    assert.ok(
      riskText.includes(`- ${prefix}:`),
      `risk item ${prefix} must stay visible (fair-share cap, not truncation of later items)`,
    );
  }
  // Surrogate safety: no unpaired surrogates, no replacement characters.
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(riskText),
    false,
    'no unpaired UTF-16 surrogates in the risk text',
  );
  assert.ok(
    riskText.indexOf(String.fromCharCode(0xfffd)) === -1,
    'no U+FFFD replacement character',
  );

  // The default budget guard still runs on the pr-review path — the card fits.
  const { fitsCardBudget } = await import('../src/card-budget.mjs');
  const { FEISHU_CARD_V2_PROFILE } = await import('../src/im-capability.mjs');
  assert.equal(
    fitsCardBudget(compiled.card, FEISHU_CARD_V2_PROFILE),
    true,
    'fair-share capped card must fit the profile budget',
  );
});

test('S2-T5: header-aware budget — a near-limit card with the REAL header never silently overflows (P1-6)', async () => {
  // 30 checks x 805 chars push the raw card to ~28,702 bytes — over the
  // 28,672 budget ONLY when the real [PR Review · bot] header is measured.
  // The default guard must degrade against the real envelope, never emit a
  // silently over-limit card.
  const overBudget = baseInput({
    checks: Array.from({ length: 30 }, (_, index) => ({
      name: `c${index}`,
      status: 'passed',
      detail: 'x'.repeat(805),
    })),
  });
  const compiled = compilePrReviewInput(overBudget);
  assert.equal(compiled.ok, true, JSON.stringify(compiled).slice(0, 500));
  const { fitsCardBudget } = await import('../src/card-budget.mjs');
  const { FEISHU_CARD_V2_PROFILE } = await import('../src/im-capability.mjs');
  assert.equal(
    fitsCardBudget(compiled.card, FEISHU_CARD_V2_PROFILE),
    true,
    'the default path must fit or warn — never emit a silently over-limit card',
  );
});

test('S2-T6: review_bug_matrix type-override bypass fails closed (P1-8)', () => {
  const smuggled = compilePrReviewInput(baseInput({
    review_bug_matrix: { type: 'summary', markdown: 'SMUGGLED' },
  }));
  assert.equal(smuggled.ok, false, 'a type override must never bypass validation');
  assert.ok(
    smuggled.errors.some(
      (entry) =>
        entry.field === 'review_bug_matrix.type' && entry.code === 'UNKNOWN_FIELD',
    ),
    'the smuggled type key is reported as an unknown field',
  );

  const withReviewLinks = compilePrReviewInput(baseInput({
    review_bug_matrix: {
      categories: [{ category: 'x', p0: 0, p1: 0, p2: 0 }],
      review_links: [{ label: 'X', url: 'https://example.com/x' }],
    },
  }));
  assert.equal(withReviewLinks.ok, false, 'review_links inside the matrix must fail closed');
});

test('S2-T3: review_links without review_bug_matrix warns instead of silently dropping (P2-3b)', () => {
  const compiled = compilePrReviewInput(baseInput({
    review_links: [{ label: 'R1', url: 'https://example.com/x' }],
  }));
  assert.equal(compiled.ok, true);
  const warnings = compiled.warnings ?? [];
  assert.ok(
    warnings.some((entry) => entry.code === 'REVIEW_LINKS_WITHOUT_MATRIX'),
    `expected a REVIEW_LINKS_WITHOUT_MATRIX warning, got ${JSON.stringify(warnings)}`,
  );
  assert.equal(
    JSON.stringify(compiled.card).includes('example.com/x'),
    false,
    'the orphan link must not render',
  );
});

// ── Codex Round 2 review probes (moved from the out-of-scope async file) ──

test('P1-1: compilePrReviewInput stays strictly synchronous — returns a plain result, never a thenable', () => {
  const result = compilePrReviewInput(baseInput());
  assert.equal(result && typeof result === 'object', true);
  assert.equal(typeof result.then, 'undefined', 'compile() must never return a thenable');
  assert.equal(result.ok, true);
});

test('P1-1: compilePrReviewInput with an explicit adapter degrades synchronously to core + warning (compileTemplate-safe)', () => {
  registerComposerAdapter({
    name: 'probe-r2-sync-adapter',
    compose: () => [{ type: 'summary', markdown: 'SYNC-ADAPTER-MARKER' }],
  });
  const result = compilePrReviewInput(baseInput(), { adapter: 'probe-r2-sync-adapter' });
  assert.equal(typeof result.then, 'undefined', 'sync entry stays sync even with an adapter');
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings ?? [], [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-sync-adapter' },
  ]);
});

test('P1-2: createTemplateCatalog().compileTemplate never throws TEMPLATE_COMPILE_ERROR for pr-review (sync contract holds)', async () => {
  registerComposerAdapter({
    name: 'probe-r2-catalog-adapter',
    compose: () => [{ type: 'summary', markdown: 'CATALOG-ADAPTER-MARKER' }],
  });
  const catalog = createTemplateCatalog();
  // The catalog entry stays synchronous: an explicit adapter degrades to the
  // profile-filtered core plus one structured warning — never a thrown
  // TEMPLATE_COMPILE_ERROR / SANITIZED_BOUNDS_ERROR (the R2 P1-2 regression).
  const result = catalog.compileTemplate('pr-review', baseInput(), {
    adapter: 'probe-r2-catalog-adapter',
    secrets: [],
  });
  assert.equal(typeof result.then, 'undefined', 'catalog compile stays synchronous');
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
  assert.deepEqual(result.warnings ?? [], [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-catalog-adapter' },
  ]);
  // The async entry is where an adapter result is delivered:
  const asyncResult = await compilePrReviewInputAsync(baseInput(), {
    adapter: 'probe-r2-catalog-adapter',
  });
  assert.ok(
    JSON.stringify(asyncResult.card).includes('CATALOG-ADAPTER-MARKER'),
    'the adapter marker reaches the card through the async entry',
  );
});

test('P1-2: compilePrReviewInputAsync awaits an explicit adapter and its blocks reach the card', async () => {
  registerComposerAdapter({
    name: 'probe-r2-async-adapter',
    compose: () => [{ type: 'summary', markdown: 'ASYNC-ADAPTER-MARKER' }],
  });
  const result = await compilePrReviewInputAsync(baseInput(), { adapter: 'probe-r2-async-adapter' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings ?? [], [], 'a valid adapter emits zero warnings');
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    ['summary'],
  );
  assert.ok(JSON.stringify(result.card).includes('ASYNC-ADAPTER-MARKER'));
});

test('P1-2: compilePrReviewInputAsync falls back losslessly on a throwing adapter', async () => {
  registerComposerAdapter({
    name: 'probe-r2-async-throw',
    compose: () => { throw new Error('boom'); },
  });
  const plain = compilePrReviewInput(baseInput());
  const result = await compilePrReviewInputAsync(baseInput(), { adapter: 'probe-r2-async-throw' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.blocks, plain.blocks, 'fallback is byte-identical to the sync core');
  assert.deepEqual(result.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-async-throw' },
  ]);
});

test('P1-2: compilePrReviewInputAsync returns a thenable even without an adapter (uniform async contract)', async () => {
  const result = compilePrReviewInputAsync(baseInput());
  assert.equal(typeof result.then, 'function', 'the async entry is always a thenable');
  const resolved = await result;
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.warnings ?? [], []);
});

test('P2-3a: compilePrReviewInputAsync rejects an invalid layoutHint with ComposerError (uniform async error contract)', async () => {
  registerComposerAdapter({
    name: 'probe-r2-bogus-layout',
    compose: () => [{ type: 'summary', markdown: 'X' }],
  });
  await assert.rejects(
    compilePrReviewInputAsync(baseInput(), {
      adapter: 'probe-r2-bogus-layout',
      layoutHint: 'bogus',
    }),
    (error) => error?.code === 'INVALID_LAYOUT_HINT',
    'invalid layoutHint must reject with ComposerError, not a structured envelope',
  );
});

test('P2-2: compilePrReviewInput degrades an invalid layoutHint to the same structured envelope (uniform sync/async error contract)', () => {
  const result = compilePrReviewInput(baseInput(), { layoutHint: 'bogus' });
  assert.equal(typeof result.then, 'undefined', 'sync entry stays sync');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVALID_LAYOUT_HINT');
  assert.equal(result.template, 'pr-review');
  assert.deepEqual(result.errors, [
    {
      field: '$',
      code: 'INVALID_LAYOUT_HINT',
      why: 'layout_hint must be one of compact | executive | detailed',
      hint: 'Pass a valid layout_hint through the compile context (CLI --layout-hint / MCP send_decision_card.layout_hint).',
    },
  ]);
  // The valid hints keep compiling synchronously.
  for (const hint of ['compact', 'executive', 'detailed']) {
    const compiled = compilePrReviewInput(baseInput(), { layoutHint: hint });
    assert.equal(compiled.ok, true, hint);
  }
});
