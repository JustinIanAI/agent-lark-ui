import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ComposerError,
  FEISHU_CARD_V2_PROFILE,
  MAX_BLOCKS,
  TemplateValidationError,
  compileTemplate,
  createImCapabilityProfile,
  fitsCardBudget,
  getTemplate,
  registerTemplate,
} from '../src/index.mjs';
import {
  BaseDecisionTemplate,
  COMMON_ENVELOPE_FIELDS,
  buildEnvelopeJsonSchema,
} from '../src/templates/base-template.mjs';
import { INFO_REQUEST_MINIMAL_EXAMPLE, validateInfoRequestInput } from '../src/templates/info-request.mjs';
import { TemplateValidationError as PrReviewTemplateValidationError } from '../src/templates/pr-review.mjs';
import { TemplateValidationError as SharedTemplateValidationError, requiredText } from '../src/templates/shared.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PILOT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: 'Approve', style: 'primary' }),
  Object.freeze({ id: 'reject', label: 'Reject', style: 'danger' }),
]);

const PILOT_SCHEMA = buildEnvelopeJsonSchema({
  $id: 'https://agent-lark-ui.dev/schemas/base-test-pilot-v1.json',
  title: 'base test pilot schema',
  description: 'Test template for BaseDecisionTemplate unit tests.',
  required: ['topic'],
  defaultOptions: PILOT_OPTIONS,
  allowInputDefault: false,
  properties: {
    topic: { type: 'string', minLength: 1, maxLength: 200 },
    notes: { type: 'string', minLength: 1, maxLength: 2000 },
    subject_code: { type: 'string', minLength: 1, maxLength: 64 },
  },
});

const PILOT_EXAMPLE = Object.freeze({
  request_id: 'req_base_pilot_001',
  source_bot: 'pilot-bot',
  topic: 'Confirm deployment window',
  notes: 'All staging checks passed.',
  subject_code: 'PILOT-42',
});

class PilotTemplate extends BaseDecisionTemplate {
  constructor(overrides = {}) {
    super({
      name: overrides.name ?? 'base-test-pilot',
      version: overrides.version ?? '1.0',
      description: 'Pilot template subclass for BaseDecisionTemplate tests.',
      titlePrefix: 'Pilot',
      defaultOptions: PILOT_OPTIONS,
      allowInputDefault: false,
      jsonSchema: PILOT_SCHEMA,
      minimalExample: PILOT_EXAMPLE,
      ...overrides,
    });
    this._extraBlocks = overrides.extraBlocks ?? null;
    this._includeActions = overrides.includeActions ?? false;
    this._customRenderCard = overrides.customRenderCard ?? null;
  }

  getDomainFields() {
    return ['topic', 'notes', 'subject_code'];
  }

  getRequiredFields() {
    return ['topic'];
  }

  validateDomainFields(input, missing) {
    const topic = requiredText(missing, input.topic, 'topic', {
      max: 200,
      hint: 'Provide a concise topic.',
    });
    const subjectCode =
      typeof input.subject_code === 'string' && input.subject_code.trim() !== ''
        ? input.subject_code.trim()
        : 'PILOT-1';
    return {
      topic,
      notes: typeof input.notes === 'string' ? input.notes : null,
      subjectCode,
      title: topic ?? '',
      summary: topic ?? 'probe',
      probeSummary: topic ?? 'probe',
      subjectId: `pilot:${subjectCode}`,
    };
  }

  buildContentBlocks(prepared) {
    if (this._extraBlocks) {
      return this._extraBlocks(prepared);
    }
    const blocks = [{ type: 'summary', markdown: `**${prepared.topic}**` }];
    if (prepared.notes) {
      blocks.push({
        type: 'callout',
        tone: 'info',
        title: 'Notes',
        markdown: prepared.notes,
      });
    }
    if (this._includeActions) {
      blocks.push(/** @type {any} */ ({ type: 'actions', request: prepared.request }));
    }
    return blocks;
  }

  getSubjectBinding(prepared) {
    return {
      subjectId: `pilot:${prepared.subjectCode}`,
      rawId: prepared.subjectCode,
      idField: 'subject_code',
    };
  }

  renderCard(prepared, blocks, options) {
    if (this._customRenderCard) {
      return this._customRenderCard(prepared, blocks, options);
    }
    return super.renderCard(prepared, blocks, options);
  }
}

test('BaseDecisionTemplate constructor validates required config', () => {
  assert.throws(() => new BaseDecisionTemplate(null), TypeError);
  assert.throws(() => new BaseDecisionTemplate({}), TypeError);
  assert.throws(() => new BaseDecisionTemplate({ name: '   ' }), TypeError);
});

test('BaseDecisionTemplate.toTemplate() returns frozen plain object compatible with registerTemplate/cloneTemplateValue', () => {
  const instance = new PilotTemplate({ name: 'base-test-registry-compat' });
  const plain = instance.toTemplate();

  assert.equal(Object.isFrozen(plain), true);
  assert.equal(Object.getPrototypeOf(plain), Object.prototype);
  assert.equal(plain.name, 'base-test-registry-compat');
  assert.equal(plain.version, '1.0');
  assert.equal(typeof plain.validate, 'function');
  assert.equal(typeof plain.compile, 'function');
  assert.equal(typeof plain.getSchema, 'function');

  // registerTemplate runs cloneTemplateValue() which rejects class instances
  assert.throws(() => registerTemplate(instance), /plain object/i);
  const registered = registerTemplate(plain);
  assert.equal(getTemplate('base-test-registry-compat'), registered);

  const compiled = compileTemplate('base-test-registry-compat', PILOT_EXAMPLE);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'base-test-registry-compat');
  assert.equal(compiled.card.schema, '2.0');
});

test('BaseDecisionTemplate unifies envelope validation and MISSING_REQUIRED_EVIDENCE diagnostics', () => {
  const tpl = new PilotTemplate();

  // Non-object input produces standardized MISSING_REQUIRED_EVIDENCE
  const nonObj = tpl.validate('not-an-object');
  assert.equal(nonObj.ok, false);
  assert.equal(nonObj.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(nonObj.template, 'base-test-pilot');
  assert.deepEqual(
    nonObj.missing.map((entry) => entry.field),
    ['request_id', 'source_bot', 'topic'],
  );

  // Empty object reports missing request_id, source_bot, and domain required fields
  const empty = tpl.validate({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(empty.missing.some((e) => e.field === 'request_id'));
  assert.ok(empty.missing.some((e) => e.field === 'source_bot'));
  assert.ok(empty.missing.some((e) => e.field === 'topic'));

  // Invalid request_id variations
  for (const badId of [123, '   ', 'a'.repeat(129), 'req\nbad', '-bad-start']) {
    const res = tpl.validate({ ...PILOT_EXAMPLE, request_id: badId });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MISSING_REQUIRED_EVIDENCE');
    assert.ok(res.missing.some((e) => e.field === 'request_id'));
  }

  // source_agent alias accepted
  const withAlias = tpl.validate({
    request_id: 'req_alias_1',
    source_agent: 'alias-agent',
    topic: 'Use alias',
  });
  assert.deepEqual(withAlias, {
    ok: true,
    template: 'base-test-pilot',
    schema_version: '1.0',
  });

  // Unknown field, forbidden key, sparse array, over-limit images/tables
  const unknown = tpl.validate({ ...PILOT_EXAMPLE, extra_field: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.code === 'UNKNOWN_FIELD'));

  const polluted = JSON.parse(
    JSON.stringify(PILOT_EXAMPLE).replace('"topic"', '"__proto__":{"polluted":true},"topic"'),
  );
  const forbidden = tpl.validate(polluted);
  assert.equal(forbidden.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbidden.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const sparseImages = [];
  sparseImages[1] = { img_key: 'img_valid_1' };
  const sparse = tpl.validate({ ...PILOT_EXAMPLE, images: sparseImages });
  assert.equal(sparse.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparse.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const tooManyImages = tpl.validate({
    ...PILOT_EXAMPLE,
    images: Array.from({ length: 6 }, (_, i) => ({ img_key: `img_k_${i}` })),
  });
  assert.equal(tooManyImages.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(tooManyImages.errors.some((e) => e.field === 'images' && e.code === 'INVALID_LENGTH'));

  // assertValid throws TemplateValidationError on failure and passes on success
  assert.deepEqual(tpl.assertValid(PILOT_EXAMPLE), {
    ok: true,
    template: 'base-test-pilot',
    schema_version: '1.0',
  });
  assert.throws(
    () => tpl.assertValid({}),
    /** @type {(err: any) => any} */ (
      (err) =>
        err instanceof TemplateValidationError &&
        err.code === 'MISSING_REQUIRED_EVIDENCE' &&
        err.template === 'base-test-pilot'
    ),
  );
});

test('BaseDecisionTemplate sync & async compilation lifecycle, layoutHint, and adapters', async () => {
  const tpl = new PilotTemplate();

  // Sync compile appends actions block automatically and builds Card 2.0
  const syncRes = tpl.compile(PILOT_EXAMPLE);
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.blocks.length, 3);
  assert.equal(syncRes.blocks[2].type, 'actions');
  assert.equal(syncRes.card.schema, '2.0');
  assert.equal(syncRes.card.header.title.content, '[Pilot · pilot-bot] Confirm deployment window');
  assert.deepEqual(syncRes.elements, syncRes.card.body.elements);

  // Subclass returning its own actions block does not get a duplicate
  const withOwnActions = new PilotTemplate({ includeActions: true });
  const ownRes = withOwnActions.compile(PILOT_EXAMPLE);
  assert.equal(ownRes.ok, true);
  assert.equal(ownRes.blocks.filter((b) => b.type === 'actions').length, 1);

  // Invalid layoutHint: sync returns structured INVALID_LAYOUT_HINT envelope
  const badHintSync = tpl.compile(PILOT_EXAMPLE, { layoutHint: 'invalid-mode' });
  assert.equal(badHintSync.ok, false);
  assert.equal(badHintSync.code, 'INVALID_LAYOUT_HINT');
  assert.equal(badHintSync.errors[0].code, 'INVALID_LAYOUT_HINT');

  // Invalid layoutHint: async rejects with ComposerError
  await assert.rejects(
    () => tpl.compileAsync(PILOT_EXAMPLE, { layoutHint: 'invalid-mode' }),
    /** @type {(err: any) => any} */ ((err) => err instanceof ComposerError && err.code === 'INVALID_LAYOUT_HINT'),
  );

  // Sync compile with explicit adapter degrades to core + COMPOSER_ADAPTER_FALLBACK warning
  const adapter = {
    name: 'test-async-adapter',
    async compose(blocks) {
      return [{ type: 'summary', markdown: '**Adapted summary**' }, blocks[blocks.length - 1]];
    },
  };
  const syncWithAdapter = tpl.compile(PILOT_EXAMPLE, { adapter });
  assert.equal(syncWithAdapter.ok, true);
  assert.ok(
    syncWithAdapter.warnings?.some((w) => w.code === 'COMPOSER_ADAPTER_FALLBACK' && w.adapter === 'test-async-adapter'),
  );
  assert.equal(syncWithAdapter.blocks[0].markdown, '**Confirm deployment window**');

  // Async compile runs the adapter and delivers its blocks with zero warnings
  const asyncWithAdapter = await tpl.compileAsync(PILOT_EXAMPLE, { adapter });
  assert.equal(asyncWithAdapter.ok, true);
  assert.equal(asyncWithAdapter.warnings, undefined);
  assert.equal(asyncWithAdapter.blocks[0].markdown, '**Adapted summary**');

  // Async compile with throwing adapter falls back losslessly with COMPOSER_ADAPTER_FALLBACK
  const failingAdapter = {
    name: 'failing-adapter',
    async compose() {
      throw new Error('adapter exploded');
    },
  };
  const asyncFallback = await tpl.compileAsync(PILOT_EXAMPLE, {
    adapter: failingAdapter,
  });
  assert.equal(asyncFallback.ok, true);
  assert.ok(
    asyncFallback.warnings?.some(
      (w) => w.code === 'COMPOSER_ADAPTER_FALLBACK' && w.adapter === 'failing-adapter' && w.reason === 'error',
    ),
  );
  assert.equal(asyncFallback.blocks[0].markdown, '**Confirm deployment window**');

  // MAX_BLOCKS enforcement
  const tooManyBlocks = new PilotTemplate({
    extraBlocks: () =>
      Array.from({ length: MAX_BLOCKS + 1 }, (_, i) => ({
        type: 'summary',
        markdown: `block ${i}`,
      })),
  });
  const maxBlocksRes = tooManyBlocks.compile(PILOT_EXAMPLE);
  assert.equal(maxBlocksRes.ok, false);
  assert.equal(maxBlocksRes.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(maxBlocksRes.errors[0].code, 'MAX_BLOCKS_EXCEEDED');
});

test('BaseDecisionTemplate checks fitsCardBudget and emits single CARD_BUDGET_UNFIT warning when card exceeds budget', () => {
  const tightProfile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    card_byte_limit: 512,
    element_limit: 1,
  });

  // Case 1: Normal renderCard with tight profile -> degradeCardBudget / fitsCardBudget emits exactly one CARD_BUDGET_UNFIT
  const tpl = new PilotTemplate();
  const res = tpl.compile(PILOT_EXAMPLE, { capabilityProfile: tightProfile });
  assert.equal(res.ok, true);
  assert.equal(fitsCardBudget(res.card, tightProfile), false);
  const unfitWarnings = (res.warnings ?? []).filter((w) => w.code === 'CARD_BUDGET_UNFIT');
  assert.equal(unfitWarnings.length, 1);

  // Case 2: Custom renderCard that bypasses degradeCardBudget -> base fitsCardBudget check still catches overflow
  const customRenderTpl = new PilotTemplate({
    customRenderCard: () => ({
      schema: '2.0',
      config: { width_mode: 'fill', update_multi: true },
      header: {
        title: { tag: 'plain_text', content: 'Huge card' },
        template: 'blue',
      },
      body: {
        elements: [
          { tag: 'markdown', content: 'x'.repeat(1000) },
          { tag: 'markdown', content: 'y'.repeat(1000) },
        ],
      },
    }),
  });
  const res2 = customRenderTpl.compile(PILOT_EXAMPLE, {
    capabilityProfile: tightProfile,
  });
  assert.equal(res2.ok, true);
  const unfit2 = (res2.warnings ?? []).filter((w) => w.code === 'CARD_BUDGET_UNFIT');
  assert.equal(unfit2.length, 1);
  assert.ok(unfit2[0].bytes_over > 0);
  assert.ok(unfit2[0].elements_over > 0);
});

test('BaseDecisionTemplate sanitizes secrets, re-binds subject_id, and fails closed on SECRET_IN_SUBJECT', () => {
  const tpl = new PilotTemplate();
  const secret = 'super-secret-token-xyz';

  const compiled = tpl.compile(
    {
      ...PILOT_EXAMPLE,
      topic: `Deploy with ${secret}`,
      notes: `Bearer ${secret} token=inline`,
    },
    { secrets: [secret] },
  );
  assert.equal(compiled.ok, true);
  assert.equal(JSON.stringify(compiled).includes(secret), false);
  assert.equal(compiled.request.subject_id, 'pilot:PILOT-42');

  // Configured secret overlapping subject_id prefix fails closed with SECRET_IN_SUBJECT
  const overlap = tpl.compile(PILOT_EXAMPLE, { secrets: ['pilot:PILOT-42'] });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(overlap.errors[0].code, 'SECRET_IN_SUBJECT');
});

test('buildEnvelopeJsonSchema and getSchema() sanitize and return defensive copies', () => {
  assert.equal(Object.isFrozen(COMMON_ENVELOPE_FIELDS), true);
  assert.equal(Object.isFrozen(PILOT_SCHEMA), true);
  assert.equal(PILOT_SCHEMA.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(PILOT_SCHEMA.required, ['request_id', 'topic']);
  assert.deepEqual(PILOT_SCHEMA.anyOf, [{ required: ['source_bot'] }, { required: ['source_agent'] }]);
  for (const field of COMMON_ENVELOPE_FIELDS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(PILOT_SCHEMA.properties, field),
      `missing envelope property ${field}`,
    );
  }

  const tpl = new PilotTemplate();
  const schema1 = tpl.getSchema();
  assert.equal(schema1.template, 'base-test-pilot');
  assert.equal(schema1.schema_version, '1.0');
  schema1.json_schema.title = 'mutated';
  schema1.minimal_example.topic = 'mutated';

  const schema2 = tpl.getSchema();
  assert.notEqual(schema2.json_schema.title, 'mutated');
  assert.notEqual(schema2.minimal_example.topic, 'mutated');

  const scrubbed = tpl.getSchema({ secrets: ['base-test-pilot'] });
  assert.equal(JSON.stringify(scrubbed).includes('base-test-pilot'), false);
});

test('info-request.mjs pilot is decoupled from concrete IM rendering and composer layers', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/templates/info-request.mjs'), 'utf8');
  assert.equal(source.includes('hitl-card.mjs'), false);
  assert.equal(source.includes('l4-pipeline.mjs'), false);
  assert.equal(source.includes('card-budget.mjs'), false);
  assert.equal(source.includes('ui-composer.mjs'), false);
  assert.equal(source.includes('extends BaseDecisionTemplate'), true);
});

test('TemplateValidationError is defined in shared.mjs, re-exported from pr-review.mjs, and base-template.mjs has no pr-review import', () => {
  assert.equal(TemplateValidationError, SharedTemplateValidationError);
  assert.equal(TemplateValidationError, PrReviewTemplateValidationError);

  const baseSource = fs.readFileSync(path.join(ROOT, 'src/templates/base-template.mjs'), 'utf8');
  assert.equal(baseSource.includes('./pr-review.mjs'), false);
});

test('validateInfoRequestInput fails closed on throwing getters/Proxies on decision and decision.url', () => {
  // Case 1: getter on decision.url throws immediately on first read
  const immediateThrow = {
    ...INFO_REQUEST_MINIMAL_EXAMPLE,
    decision: {
      id: 'IR-THROW-1',
      title: 'Immediate throw test',
      get url() {
        throw new Error('getter exploded');
      },
    },
  };
  const res1 = validateInfoRequestInput(immediateThrow);
  assert.equal(res1.ok, false);
  assert.equal(res1.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(res1.errors.some((e) => e.code === 'INVALID_INPUT'));

  // Case 2: getter on decision.url succeeds during scanForbiddenKeys +
  // sanitizeInputValue and throws on the third read inside sanitizeDomainInput
  let reads = 0;
  const thirdReadThrow = {
    ...INFO_REQUEST_MINIMAL_EXAMPLE,
    decision: {
      id: 'IR-THROW-2',
      title: 'Third read throw test',
      get url() {
        reads += 1;
        if (reads > 2) throw new Error('sanitizeDomainInput read exploded');
        return 'https://example.com/decision/2';
      },
    },
  };
  const res2 = validateInfoRequestInput(thirdReadThrow);
  assert.equal(res2.ok, true);
  assert.ok(reads >= 3);

  // Case 3: Proxy throwing on decision access
  const proxyInput = new Proxy(
    { ...INFO_REQUEST_MINIMAL_EXAMPLE },
    {
      get(target, prop, receiver) {
        if (prop === 'decision') throw new Error('proxy decision exploded');
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  const res3 = validateInfoRequestInput(proxyInput);
  assert.equal(res3.ok, false);
  assert.equal(res3.code, 'INVALID_TEMPLATE_INPUT');
});

test('BaseDecisionTemplate runs all templates through unified buildContentBlocks(prepared, { profile, layoutHint })', async () => {
  const { buildPrReviewBlocks } = await import('../src/templates/pr-review-composer.mjs');

  class DecisionSurfacePilot extends BaseDecisionTemplate {
    constructor() {
      super({
        name: 'decision-surface-pilot',
        version: '1.0',
        description: 'Test template exercising unified buildContentBlocks with profile and layoutHint.',
        titlePrefix: 'PR Review',
        defaultOptions: PILOT_OPTIONS,
        jsonSchema: PILOT_SCHEMA,
        minimalExample: PILOT_EXAMPLE,
      });
    }

    getDomainFields() {
      return ['topic', 'notes', 'subject_code'];
    }

    getRequiredFields() {
      return ['topic'];
    }

    validateDomainFields(input, missing) {
      const topic = requiredText(missing, input.topic, 'topic', {
        max: 200,
        hint: 'Provide a concise topic.',
      });
      return {
        pr: {
          repo: 'org/repo',
          number: 63,
          title: topic ?? '',
          url: 'https://github.com/org/repo/pull/63',
          headSha: 'df799e779eff',
        },
        verdictSummary: topic ?? 'Summary',
        ciStatus: {
          state: 'passed',
          summary: 'All checks passed',
        },
        review: null,
        checks: [],
        risks: [],
        evidenceMarkdown: typeof input.notes === 'string' ? input.notes : null,
        title: topic ?? '',
        summary: topic ?? 'probe',
        probeSummary: topic ?? 'probe',
        subjectId: 'pr:org/repo#63',
      };
    }

    buildContentBlocks(prepared, options = {}) {
      return buildPrReviewBlocks(prepared, options);
    }
  }

  const tpl = new DecisionSurfacePilot();
  assert.equal('useDecisionSurfaceComposer' in tpl, false);

  // Sync compile (detailed + compact)
  const detailedSync = tpl.compile(PILOT_EXAMPLE, { layoutHint: 'detailed' });
  assert.equal(detailedSync.ok, true);
  assert.equal(detailedSync.card.schema, '2.0');
  assert.ok(detailedSync.blocks.length <= MAX_BLOCKS);
  assert.equal(detailedSync.blocks[detailedSync.blocks.length - 1].type, 'actions');

  const compactSync = tpl.compile(PILOT_EXAMPLE, { layoutHint: 'compact' });
  assert.equal(compactSync.ok, true);
  assert.ok(compactSync.blocks.length <= detailedSync.blocks.length);

  // Sync compile with explicit adapter emits COMPOSER_ADAPTER_FALLBACK
  const validAdapter = {
    name: 'ds-adapter',
    async compose(blocks) {
      const actionsBlock = blocks.find((b) => b.type === 'actions');
      return [{ type: 'summary', markdown: '**Custom Decision Surface**' }, actionsBlock];
    },
  };
  const syncAdapterRes = tpl.compile(PILOT_EXAMPLE, { adapter: validAdapter });
  assert.equal(syncAdapterRes.ok, true);
  assert.ok(syncAdapterRes.warnings?.some((w) => w.code === 'COMPOSER_ADAPTER_FALLBACK' && w.adapter === 'ds-adapter'));

  // Async compile without adapter matches core with zero warnings
  const asyncCore = await tpl.compileAsync(PILOT_EXAMPLE);
  assert.equal(asyncCore.ok, true);
  assert.equal(asyncCore.warnings, undefined);
  assert.deepEqual(asyncCore.blocks, detailedSync.blocks);

  // Async compile with valid adapter delivers adapted blocks with zero warnings
  const asyncAdapted = await tpl.compileAsync(PILOT_EXAMPLE, {
    adapter: validAdapter,
  });
  assert.equal(asyncAdapted.ok, true);
  assert.equal(asyncAdapted.warnings, undefined);
  assert.equal(asyncAdapted.blocks[0].markdown, '**Custom Decision Surface**');

  // Async compile with failing adapter falls back to core + COMPOSER_ADAPTER_FALLBACK
  const failingAdapter = {
    name: 'ds-failing',
    async compose() {
      throw new Error('decision surface adapter failure');
    },
  };
  const asyncFailed = await tpl.compileAsync(PILOT_EXAMPLE, {
    adapter: failingAdapter,
  });
  assert.equal(asyncFailed.ok, true);
  assert.ok(
    asyncFailed.warnings?.some(
      (w) => w.code === 'COMPOSER_ADAPTER_FALLBACK' && w.adapter === 'ds-failing' && w.reason === 'error',
    ),
  );
  assert.deepEqual(asyncFailed.blocks, detailedSync.blocks);

  // Async compile with adapter exceeding MAX_BLOCKS falls back with invalid_output
  const overflowAdapter = {
    name: 'ds-overflow',
    async compose(blocks) {
      const actionsBlock = blocks.find((b) => b.type === 'actions');
      return [
        ...Array.from({ length: MAX_BLOCKS + 2 }, (_, i) => ({
          type: 'summary',
          markdown: `overflow ${i}`,
        })),
        actionsBlock,
      ];
    },
  };
  const asyncOverflow = await tpl.compileAsync(PILOT_EXAMPLE, {
    adapter: overflowAdapter,
  });
  assert.equal(asyncOverflow.ok, true);
  assert.ok(
    asyncOverflow.warnings?.some(
      (w) => w.code === 'COMPOSER_ADAPTER_FALLBACK' && w.adapter === 'ds-overflow' && w.reason === 'invalid_output',
    ),
  );
  assert.ok(asyncOverflow.blocks.length <= MAX_BLOCKS);

  // Core composition caps blocks at <= MAX_BLOCKS even with large evidence + small max_block_markdown
  const smallChunkProfile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    max_block_markdown: 300,
  });
  const bigEvidenceRes = tpl.compile(
    { ...PILOT_EXAMPLE, notes: 'line of evidence\n'.repeat(100) },
    { capabilityProfile: smallChunkProfile },
  );
  assert.equal(bigEvidenceRes.ok, true);
  assert.ok(bigEvidenceRes.blocks.length <= MAX_BLOCKS);
});

test('pr-review.mjs is migrated to BaseDecisionTemplate and decoupled from rendering/pipeline/composer layers', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/templates/pr-review.mjs'), 'utf8');
  assert.equal(source.includes('hitl-card.mjs'), false);
  assert.equal(source.includes('l4-pipeline.mjs'), false);
  assert.equal(source.includes('card-budget.mjs'), false);
  assert.equal(source.includes('ui-composer.mjs'), false);
  assert.equal(source.includes('im-capability.mjs'), false);
  assert.equal(source.includes('extends BaseDecisionTemplate'), true);
  assert.equal(source.includes('buildEnvelopeJsonSchema('), true);

  const prMod = await import('../src/templates/pr-review.mjs');
  const requiredExports = [
    'PR_REVIEW_TEMPLATE',
    'PR_REVIEW_SCHEMA_VERSION',
    'PR_CI_STATES',
    'PR_REVIEW_STATES',
    'DEFAULT_PR_REVIEW_OPTIONS',
    'TemplateValidationError',
    'detectLowSignalSummary',
    'validateTemplateInput',
    'assertValidTemplateInput',
    'prReviewHeaderTemplate',
    'compilePrReviewInput',
    'compilePrReviewInputAsync',
    'PR_REVIEW_JSON_SCHEMA',
    'PR_REVIEW_MINIMAL_EXAMPLE',
    'getPrReviewSchema',
    'getSchema',
    'prReviewTemplate',
  ];
  for (const name of requiredExports) {
    assert.ok(name in prMod, `missing export ${name} from pr-review.mjs`);
  }

  // prReviewTemplate is a frozen plain object literal (compatible with cloneTemplateValue)
  assert.equal(Object.isFrozen(prMod.prReviewTemplate), true);
  assert.equal(Object.getPrototypeOf(prMod.prReviewTemplate), Object.prototype);
  assert.equal(prMod.prReviewTemplate.name, 'pr-review');

  // prReviewHeaderTemplate fallback still resolves standard DecisionRequest headers without importing hitl-card.mjs
  assert.equal(prMod.prReviewHeaderTemplate({ kind: 'choice', urgency: 'normal' }, 'unknown'), 'blue');
  assert.equal(prMod.prReviewHeaderTemplate({ kind: 'approval', urgency: 'normal' }, 'unknown'), 'orange');
  assert.equal(prMod.prReviewHeaderTemplate({ kind: 'approval', urgency: 'normal' }, 'passed'), 'green');
  assert.equal(prMod.prReviewHeaderTemplate({ kind: 'approval', urgency: 'critical' }, 'passed'), 'red');

  // Throwing getters on pr.url / review.url fail closed
  const throwingPr = {
    ...prMod.PR_REVIEW_MINIMAL_EXAMPLE,
    pr: {
      ...prMod.PR_REVIEW_MINIMAL_EXAMPLE.pr,
      get url() {
        throw new Error('pr.url getter exploded');
      },
    },
  };
  const throwRes = prMod.validateTemplateInput(throwingPr);
  assert.equal(throwRes.ok, false);
  assert.equal(throwRes.code, 'INVALID_TEMPLATE_INPUT');

  // getSubjectBinding() enforces SECRET_IN_SUBJECT fail-closed check when a secret overlaps subject_id
  const overlapSecret = `pr:${prMod.PR_REVIEW_MINIMAL_EXAMPLE.pr.repo}#${prMod.PR_REVIEW_MINIMAL_EXAMPLE.pr.number}`;
  const secretSubjectRes = prMod.compilePrReviewInput(prMod.PR_REVIEW_MINIMAL_EXAMPLE, {
    secrets: [overlapSecret],
  });
  assert.equal(secretSubjectRes.ok, false);
  assert.equal(secretSubjectRes.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(secretSubjectRes.errors.find((e) => e.field === 'subject_id')?.code, 'SECRET_IN_SUBJECT');
  assert.equal(
    JSON.stringify(secretSubjectRes).includes(overlapSecret),
    false,
    'must fail closed without leaking the secret',
  );

  // review_rounds[].url sanitizes from rawInput without double-redacting clean URLs
  const roundsRes = prMod.compilePrReviewInput(
    {
      ...prMod.PR_REVIEW_MINIMAL_EXAMPLE,
      review_rounds: [
        {
          round: 1,
          verdict: 'approved',
          p0: 0,
          p1: 0,
          p2: 1,
          resolved: { p0: 0, p1: 0, p2: 1 },
          url: 'https://github.com/acme/repo/pull/1#discussion_r12345',
        },
      ],
    },
    { secrets: ['unrelated-secret-value'] },
  );
  assert.equal(roundsRes.ok, true, JSON.stringify(roundsRes.errors));
  assert.equal(JSON.stringify(roundsRes).includes('https://github.com/acme/repo/pull/1#discussion_r12345'), true);
});

test('BaseDecisionTemplate supports resolveHeaderTemplate, optionsErrorsAsMissing, detailMarkdown, and propertyOrder', () => {
  class HookTestTemplate extends BaseDecisionTemplate {
    constructor(overrides = {}) {
      super({
        name: 'hook-test-tpl',
        version: '1.0',
        description: 'Tests new BaseDecisionTemplate hooks.',
        titlePrefix: 'Hook',
        defaultOptions: PILOT_OPTIONS,
        optionsErrorsAsMissing: overrides.optionsErrorsAsMissing ?? true,
        jsonSchema: buildEnvelopeJsonSchema({
          $id: 'https://agent-lark-ui.dev/schemas/hook-test-v1.json',
          title: 'hook test',
          description: 'hook test schema',
          required: ['topic'],
          propertyOrder: ['request_id', 'options', 'topic', 'source_bot'],
          defaultOptions: PILOT_OPTIONS,
          properties: {
            topic: { type: 'string', minLength: 1, maxLength: 200 },
          },
        }),
        minimalExample: {
          request_id: 'req_hook_1',
          source_bot: 'hook-bot',
          topic: 'Hook test',
        },
      });
      this._headerColor = overrides.headerColor;
    }

    getDomainFields() {
      return ['topic'];
    }

    getRequiredFields() {
      return ['topic'];
    }

    validateDomainFields(input, missing) {
      const topic = requiredText(missing, input.topic, 'topic', {
        max: 200,
        hint: 'Provide topic.',
      });
      return {
        topic,
        title: topic ?? '',
        summary: topic ?? 'probe',
        detailMarkdown: '## Details\n\nExtra context',
      };
    }

    resolveHeaderTemplate() {
      return this._headerColor;
    }

    buildContentBlocks(prepared) {
      return [{ type: 'summary', markdown: prepared.topic }];
    }
  }

  // resolveHeaderTemplate custom color vs fallback
  const greenTpl = new HookTestTemplate({ headerColor: 'green' });
  const greenRes = greenTpl.compile({
    request_id: 'req_hook_1',
    source_bot: 'hook-bot',
    topic: 'Green header',
  });
  assert.equal(greenRes.ok, true);
  assert.equal(greenRes.card.header.template, 'green');
  assert.equal(greenRes.request.detail_markdown, '## Details\n\nExtra context');

  const defaultHeaderTpl = new HookTestTemplate({ headerColor: undefined });
  const defaultHeaderRes = defaultHeaderTpl.compile({
    request_id: 'req_hook_2',
    source_bot: 'hook-bot',
    topic: 'Default header',
  });
  assert.equal(defaultHeaderRes.ok, true);
  assert.equal(defaultHeaderRes.card.header.template, 'orange');

  // optionsErrorsAsMissing: true routes non-array, sparse, and protocol-invalid options to MISSING_REQUIRED_EVIDENCE
  const nonArrayOpts = greenTpl.compile({
    request_id: 'req_hook_3',
    source_bot: 'hook-bot',
    topic: 'Bad opts',
    options: 'not-an-array',
  });
  assert.equal(nonArrayOpts.ok, false);
  assert.equal(nonArrayOpts.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(nonArrayOpts.missing.some((e) => e.field === 'options'));

  const sparseOpts = [];
  sparseOpts[1] = { id: 'a', label: 'A' };
  const sparseRes = greenTpl.compile({
    request_id: 'req_hook_4',
    source_bot: 'hook-bot',
    topic: 'Sparse opts',
    options: sparseOpts,
  });
  assert.equal(sparseRes.ok, false);
  assert.equal(sparseRes.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(sparseRes.missing.some((e) => e.field === 'options[0]'));

  const tooManyOpts = greenTpl.compile({
    request_id: 'req_hook_5',
    source_bot: 'hook-bot',
    topic: 'Too many opts',
    options: Array.from({ length: 5 }, (_, i) => ({ id: `o${i}`, label: `O${i}` })),
  });
  assert.equal(tooManyOpts.ok, false);
  assert.equal(tooManyOpts.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooManyOpts.missing.some((e) => e.field === 'options'));

  // propertyOrder preserves leading serialized JSON key order
  const keys = Object.keys(greenTpl.jsonSchema.properties);
  assert.deepEqual(keys.slice(0, 4), ['request_id', 'options', 'topic', 'source_bot']);
});

test('all six newly migrated built-in templates extend BaseDecisionTemplate, support layoutHint/CARD_BUDGET_UNFIT/SECRET_IN_SUBJECT, and export frozen plain objects', async () => {
  const migratedTemplates = [
    {
      name: 'contract-change',
      file: 'src/templates/contract-change.mjs',
      templateExport: 'contractChangeTemplate',
      compileExport: 'compileContractChangeInput',
      exampleExport: 'CONTRACT_CHANGE_MINIMAL_EXAMPLE',
      subjectPrefix: 'contract:',
    },
    {
      name: 'risk-authorization',
      file: 'src/templates/risk-authorization.mjs',
      templateExport: 'riskAuthorizationTemplate',
      compileExport: 'compileRiskAuthorizationInput',
      exampleExport: 'RISK_AUTHORIZATION_MINIMAL_EXAMPLE',
      subjectPrefix: 'risk-authorization:',
    },
    {
      name: 'release-approval',
      file: 'src/templates/release-approval.mjs',
      templateExport: 'releaseApprovalTemplate',
      compileExport: 'compileReleaseApprovalInput',
      exampleExport: 'RELEASE_APPROVAL_MINIMAL_EXAMPLE',
      subjectPrefix: 'release:',
    },
    {
      name: 'resource-coordination',
      file: 'src/templates/resource-coordination.mjs',
      templateExport: 'resourceCoordinationTemplate',
      compileExport: 'compileResourceCoordinationInput',
      exampleExport: 'RESOURCE_COORDINATION_MINIMAL_EXAMPLE',
      subjectPrefix: 'resource-coordination:',
    },
    {
      name: 'tech-decision',
      file: 'src/templates/tech-decision.mjs',
      templateExport: 'techDecisionTemplate',
      compileExport: 'compileTechDecisionInput',
      exampleExport: 'TECH_DECISION_MINIMAL_EXAMPLE',
      subjectPrefix: 'tech-decision:',
    },
    {
      name: 'execution-blocked',
      file: 'src/templates/execution-blocked.mjs',
      templateExport: 'executionBlockedTemplate',
      compileExport: 'compileExecutionBlockedInput',
      exampleExport: 'EXECUTION_BLOCKED_MINIMAL_EXAMPLE',
      subjectPrefix: 'execution-blocked:',
    },
  ];

  const tightProfile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    card_byte_limit: 512,
    element_limit: 1,
  });

  for (const spec of migratedTemplates) {
    const source = fs.readFileSync(path.join(ROOT, spec.file), 'utf8');
    assert.equal(
      source.includes('extends BaseDecisionTemplate'),
      true,
      `${spec.name} should extend BaseDecisionTemplate`,
    );
    assert.equal(source.includes('buildEnvelopeJsonSchema('), true, `${spec.name} should use buildEnvelopeJsonSchema`);
    assert.equal(source.includes('hitl-card.mjs'), false, `${spec.name} must not import hitl-card.mjs`);
    assert.equal(source.includes('l4-pipeline.mjs'), false, `${spec.name} must not import l4-pipeline.mjs`);
    assert.equal(source.includes('card-budget.mjs'), false, `${spec.name} must not import card-budget.mjs`);
    assert.equal(source.includes('ui-composer.mjs'), false, `${spec.name} must not import ui-composer.mjs`);
    assert.equal(source.includes('./pr-review.mjs'), false, `${spec.name} must not import ./pr-review.mjs`);

    const mod = await import(`../${spec.file}`);
    const tpl = mod[spec.templateExport];
    const compile = mod[spec.compileExport];
    const example = mod[spec.exampleExport];

    // Frozen plain object literal (compatible with cloneTemplateValue / registerTemplate)
    assert.equal(Object.isFrozen(tpl), true, `${spec.name} template export must be frozen`);
    assert.equal(Object.getPrototypeOf(tpl), Object.prototype, `${spec.name} template export must be a plain object`);
    assert.equal(tpl.name, spec.name);
    assert.equal(getTemplate(spec.name).name, spec.name);

    // layoutHint support: compact, executive, detailed succeed; invalid returns INVALID_LAYOUT_HINT
    for (const layoutHint of ['compact', 'executive', 'detailed']) {
      const res = compile(example, { layoutHint });
      assert.equal(res.ok, true, `${spec.name} failed with layoutHint=${layoutHint}`);
      assert.equal(res.card.schema, '2.0');
    }
    const badHint = compile(example, { layoutHint: 'invalid-mode' });
    assert.equal(badHint.ok, false, `${spec.name} must reject invalid layoutHint`);
    assert.equal(badHint.code, 'INVALID_LAYOUT_HINT');

    // CARD_BUDGET_UNFIT warning under tight capability profile
    const tightRes = compile(example, { capabilityProfile: tightProfile });
    assert.equal(tightRes.ok, true, `${spec.name} should still return ok under tight profile`);
    assert.equal(fitsCardBudget(tightRes.card, tightProfile), false);
    const unfitWarnings = (tightRes.warnings ?? []).filter((w) => w.code === 'CARD_BUDGET_UNFIT');
    assert.equal(unfitWarnings.length, 1, `${spec.name} should emit exactly one CARD_BUDGET_UNFIT warning`);

    // SECRET_IN_SUBJECT fail-closed enforcement
    const baseline = compile(example);
    assert.equal(baseline.ok, true);
    const overlapSecret = baseline.request.subject_id;
    assert.equal(
      overlapSecret.startsWith(spec.subjectPrefix),
      true,
      `${spec.name} subject_id should start with ${spec.subjectPrefix}`,
    );
    const secretSubjectRes = compile(example, { secrets: [overlapSecret] });
    assert.equal(secretSubjectRes.ok, false, `${spec.name} must fail closed on SECRET_IN_SUBJECT`);
    assert.equal(secretSubjectRes.code, 'TEMPLATE_COMPILE_ERROR');
    assert.equal(
      secretSubjectRes.errors.find((e) => e.field === 'subject_id')?.code,
      'SECRET_IN_SUBJECT',
      `${spec.name} must report SECRET_IN_SUBJECT on subject_id`,
    );
    assert.equal(
      JSON.stringify(secretSubjectRes).includes(overlapSecret),
      false,
      `${spec.name} must not leak secret in SECRET_IN_SUBJECT response`,
    );
  }
});

test('external-template.mjs imports shared helpers and buildEnvelopeJsonSchema without importing pr-review.mjs', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/templates/external-template.mjs'), 'utf8');
  assert.equal(source.includes('./pr-review.mjs'), false);
  assert.equal(source.includes('./shared.mjs'), true);
  assert.equal(source.includes('buildEnvelopeJsonSchema'), true);
  assert.equal(source.includes('extends BaseDecisionTemplate'), true);
  assert.equal(source.includes('hitl-card.mjs'), false);
  assert.equal(source.includes('renderL4Blocks'), false);
  for (const removedLocal of [
    'function isDenseArray(',
    'function deepClone(',
    'function scanForbiddenDeclaration(',
    'function scanInputForbidden(',
    'function protocolHint(',
    'function missingEntry(',
    'function compileErrorEnvelope(',
    'function activeCompileProfile(',
  ]) {
    assert.equal(source.includes(removedLocal), false, `external-template.mjs must not redefine ${removedLocal}`);
  }
});

test('external template subsystem modules each stay under 1,000 lines', () => {
  const templatesDir = path.join(ROOT, 'src/templates');
  const externalFiles = fs
    .readdirSync(templatesDir)
    .filter((file) => file.startsWith('external-') && file.endsWith('.mjs'));
  assert.equal(externalFiles.length >= 4, true, `expected split external modules, found: ${externalFiles.join(', ')}`);
  for (const file of externalFiles) {
    const lines = fs.readFileSync(path.join(templatesDir, file), 'utf8').split('\n').length;
    assert.equal(lines < 1000, true, `${file} has ${lines} lines (must be < 1000)`);
  }
});

test('ExternalDecisionTemplate extends BaseDecisionTemplate with compile/compileAsync and profile parity', async () => {
  const { ExternalDecisionTemplate, buildExternalTemplate, validateExternalTemplateDefinition } = await import(
    '../src/templates/external-template.mjs'
  );
  assert.equal(Object.getPrototypeOf(ExternalDecisionTemplate), BaseDecisionTemplate);

  const rawDef = {
    template_schema_version: '1.0',
    template: 'parity-gate',
    version: '1.0',
    description: 'Parity verification external template.',
    kind: 'approval',
    title_template: 'Parity {{service}}',
    summary_template: 'Check {{service}} rollout.',
    fields: [
      { name: 'service', type: 'string', required: true, single_line: true, max_length: 80, description: 'Service' },
    ],
    blocks: [{ type: 'summary', markdown: '**Service**: {{service}}' }],
    minimal_example: {
      request_id: 'req_parity_001',
      source_bot: 'parity-bot',
      service: 'checkout-api',
    },
  };
  const validated = validateExternalTemplateDefinition(rawDef);
  assert.equal(validated.ok, true);
  const tpl = buildExternalTemplate(validated.definition);
  assert.equal(tpl.source, 'external');
  assert.equal(typeof tpl.compileAsync, 'function');

  const input = {
    request_id: 'req_parity_002',
    source_bot: 'parity-bot',
    service: 'billing-api',
  };
  const syncRes = tpl.compile(input, { capabilityProfile: FEISHU_CARD_V2_PROFILE });
  const asyncRes = await tpl.compileAsync(input, { profile: FEISHU_CARD_V2_PROFILE });
  assert.equal(syncRes.ok, true);
  assert.equal(asyncRes.ok, true);
  assert.equal(syncRes.source, 'external');
  assert.deepEqual(asyncRes, syncRes);

  const badHint = tpl.compile(input, { layoutHint: 'invalid-mode' });
  assert.equal(badHint.ok, false);
  assert.equal(badHint.code, 'INVALID_LAYOUT_HINT');
});

test('BaseDecisionTemplate.formatRenderError supports optional table-error mapping with backward-compatible fallback', () => {
  // Without tableErrorField, custom subclasses keep default '$' mapping even for TableSpecError
  const defaultTpl = new PilotTemplate();
  const tableErr = Object.assign(new Error('table cell too long'), {
    name: 'TableSpecError',
    code: 'TABLE_CELL_TOO_LONG',
  });
  assert.deepEqual(defaultTpl.formatRenderError(tableErr), {
    message: 'table cell too long',
    code: 'TABLE_CELL_TOO_LONG',
    field: '$',
  });
  assert.deepEqual(defaultTpl.formatRenderError('non-error'), {
    message: 'card rendering failed',
    code: 'COMPILE_ERROR',
    field: '$',
  });

  // With tableErrorField + tableErrorValueLabel, table errors map to the configured field and label
  const tableTpl = new PilotTemplate({
    tableErrorField: 'allocation_options',
    tableErrorValueLabel: 'allocation option',
    customRenderCard: () => {
      throw tableErr;
    },
  });
  assert.deepEqual(tableTpl.formatRenderError(tableErr), {
    message: 'comparison table exceeds safe TableSpec limits; shorten allocation option values',
    code: 'TABLE_CELL_TOO_LONG',
    field: 'allocation_options',
  });

  // BlocksValidationError and /table/i messages also map to tableErrorField
  const blocksErr = Object.assign(new Error('blocks invalid'), { name: 'BlocksValidationError' });
  assert.equal(tableTpl.formatRenderError(blocksErr).field, 'allocation_options');
  assert.equal(tableTpl.formatRenderError(blocksErr).code, 'COMPILE_ERROR');

  const msgTableErr = new Error('oversized table payload');
  assert.equal(tableTpl.formatRenderError(msgTableErr).field, 'allocation_options');

  // Non-table errors delegate to the default fallback
  const otherErr = Object.assign(new Error('unexpected render failure'), { code: 'RENDER_BOOM' });
  assert.deepEqual(tableTpl.formatRenderError(otherErr), {
    message: 'unexpected render failure',
    code: 'RENDER_BOOM',
    field: '$',
  });
  assert.deepEqual(tableTpl.formatRenderError(null), {
    message: 'card rendering failed',
    code: 'COMPILE_ERROR',
    field: '$',
  });

  // End-to-end compile() surfaces the mapped field and message
  const compiled = tableTpl.compile(PILOT_EXAMPLE);
  assert.equal(compiled.ok, false);
  assert.equal(compiled.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(compiled.errors[0].field, 'allocation_options');
  assert.equal(compiled.errors[0].code, 'TABLE_CELL_TOO_LONG');
  assert.equal(
    compiled.errors[0].why,
    'comparison table exceeds safe TableSpec limits; shorten allocation option values',
  );

  // Omitting tableErrorValueLabel defaults label to tableErrorField
  const fieldOnlyTpl = new PilotTemplate({ tableErrorField: 'alternatives' });
  assert.equal(
    fieldOnlyTpl.formatRenderError(tableErr).message,
    'comparison table exceeds safe TableSpec limits; shorten alternatives values',
  );
});
