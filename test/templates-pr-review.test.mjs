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
  getTemplate,
  listTemplates,
  registerTemplate,
} from '../src/templates/index.mjs';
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
  assert.deepEqual(card.config, { wide_screen_mode: true, update_multi: true });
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
