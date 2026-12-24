import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BLOCKS_SCHEMA,
  MAX_BLOCK_MARKDOWN,
  BlocksValidationError,
  renderBlocksToElements,
  validateBlocks,
} from '../src/blocks.mjs';
import { main as cliMain } from '../src/decision-send-cli.mjs';
import {
  DEFAULT_PR_REVIEW_OPTIONS,
  PR_REVIEW_JSON_SCHEMA,
  getPrReviewSchema,
  getTemplate,
  listTemplates,
  registerTemplate,
  TemplateRegistryError,
} from '../src/index.mjs';
import { compilePrReviewInput } from '../src/templates/pr-review.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import { validateTableSpec } from '../src/table-card.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BIN = path.join(ROOT, 'bin', 'agent-lark-send.mjs');

function baseInput(overrides = {}) {
  return {
    request_id: 'req_round1_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：测试通过。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

function collectByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index += 1) {
      collectByTag(node[index], tag, out);
    }
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.tag === tag) out.push(node);
  for (const value of Object.values(node)) collectByTag(value, tag, out);
  return out;
}

function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {},
  });
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => (out += chunk) },
    stderr: { write: (chunk) => (err += chunk) },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-round1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// P1-1: max-length valid inputs must compile without throwing, and block
// markdown must stay within MAX_BLOCK_MARKDOWN.
test('P1-1: maximum-length evidence and risks compile successfully within block markdown limits', () => {
  const cases = [
    ['max diff_summary', baseInput({ diff_summary: 'd'.repeat(20000) })],
    [
      'max evidence_markdown',
      baseInput({ evidence_markdown: 'e'.repeat(20000) }),
    ],
    [
      'two 10000-char evidence slots',
      baseInput({
        diff_summary: 'd'.repeat(10000),
        evidence_markdown: 'e'.repeat(10000),
      }),
    ],
    [
      '20 max-length risks',
      baseInput({
        risks: Array.from(
          { length: 20 },
          (_, index) => `${String(index).padStart(2, '0')}:${'r'.repeat(1996)}`,
        ),
      }),
    ],
  ];

  for (const [name, input] of cases) {
    let compiled;
    assert.doesNotThrow(() => {
      compiled = compilePrReviewInput(input);
    }, name);
    assert.equal(compiled.ok, true, `${name}: ${JSON.stringify(compiled)}`);
    assert.equal(compiled.card.schema, '2.0', name);
    for (const block of compiled.blocks) {
      if (typeof block.markdown === 'string') {
        assert.ok(
          block.markdown.length <= MAX_BLOCK_MARKDOWN,
          `${name}: block markdown ${block.markdown.length} > ${MAX_BLOCK_MARKDOWN}`,
        );
      }
    }
    // Rendered markdown elements also stay within the Feishu markdown limit.
    for (const element of collectByTag(compiled.card, 'markdown')) {
      assert.ok(
        element.content.length <= MAX_BLOCK_MARKDOWN,
        `${name}: rendered markdown ${element.content.length} > ${MAX_BLOCK_MARKDOWN}`,
      );
    }
    assert.equal(
      Boolean(collectByTag(compiled.card, 'button').length),
      true,
      name,
    );
  }

  // Risk/evidence content is preserved across chunks, not silently lost.
  const risks = compilePrReviewInput(cases[3][1]);
  const riskText = collectByTag(risks.card, 'markdown')
    .map((el) => el.content)
    .join('\n');
  assert.match(riskText, /00:/);
  assert.match(riskText, /19:/);

  const evidence = compilePrReviewInput(cases[2][1]);
  const evidenceText = collectByTag(evidence.card, 'collapsible_panel')
    .flatMap((panel) => collectByTag(panel, 'markdown'))
    .map((el) => el.content)
    .join('\n');
  assert.match(evidenceText, /Diff 摘要/);
  assert.match(evidenceText, /完整证据/);
  assert.ok(evidenceText.includes('d'.repeat(1000)));
  assert.ok(evidenceText.includes('e'.repeat(1000)));
});

test('P1-1: CLI converts template/block compile throws into structured JSON without stack traces', async (t) => {
  const dir = tmpDir(t);
  const requestFile = path.join(dir, 'request.json');
  fs.writeFileSync(requestFile, JSON.stringify({}), 'utf8');

  registerTemplate({
    name: 'throw-demo-template',
    compile() {
      throw new BlocksValidationError([
        {
          code: 'MAX_DEPTH',
          path: '$[0].markdown',
          message: 'boom from blocks validation',
        },
      ]);
    },
  });
  registerTemplate({
    name: 'null-return-template',
    compile() {
      return null;
    },
  });

  for (const template of ['throw-demo-template', 'null-return-template']) {
    const io = captureIo();
    const code = await cliMain(
      [
        '--template',
        template,
        '--request',
        requestFile,
        '--dry-run',
        '--json',
      ],
      { env: {}, stdout: io.stdout, stderr: io.stderr },
    );
    assert.notEqual(code, 0, template);
    const parsed = JSON.parse(io.out);
    assert.equal(parsed.ok, false, template);
    assert.equal(parsed.template, template, template);
    assert.ok(typeof parsed.code === 'string' && parsed.code.length > 0);
    assert.ok(Array.isArray(parsed.errors), template);
    assert.equal(/\n\s+at\s/.test(`${io.out}\n${io.err}`), false, template);
    assert.equal(/Error:/.test(io.out), false, template);
  }
});

// P1-2: URL markdown link injection defense.
test('P1-2: pr.url and review.url reject markdown-breaking URL characters', () => {
  const badUrls = [
    'https://github.com/acme/repo/pull/1 extra',
    'https://github.com/acme/repo/pull/1\t',
    'https://github.com/acme/repo/pull/(1)',
    'https://github.com/acme/repo/pull/[1]',
    'https://github.com/acme/repo/pull/<1>',
    'https://github.com/acme/repo/pull/`1`',
    'https://github.com/acme/repo/pull/1\u0085',
    'https://github.com/acme/repo/pull/1\u0000',
  ];
  for (const url of badUrls) {
    const result = compilePrReviewInput(
      baseInput({
        pr: { ...baseInput().pr, url },
      }),
    );
    assert.equal(result.ok, false, url);
    assert.equal(result.code, 'MISSING_REQUIRED_EVIDENCE', url);
    assert.ok(
      result.missing.some((entry) => entry.field === 'pr.url'),
      `${url}: ${JSON.stringify(result.missing)}`,
    );

    const reviewResult = compilePrReviewInput(
      baseInput({ review: { status: 'approved', url } }),
    );
    assert.equal(reviewResult.ok, false, `review: ${url}`);
    assert.ok(
      reviewResult.errors?.some(
        (entry) => entry.field === 'review.url' && entry.code === 'INVALID_URL',
      ),
      `review url: ${url}: ${JSON.stringify(reviewResult)}`,
    );
  }

  const good = compilePrReviewInput(
    baseInput({
      pr: {
        ...baseInput().pr,
        url: 'https://github.com/acme/service/pull/7?tab=files#diff-1',
      },
      review: {
        status: 'commented',
        url: 'https://github.com/acme/service/pull/7#discussion_r1',
      },
    }),
  );
  assert.equal(good.ok, true, JSON.stringify(good));
});

// P2-1: options omitted/default/schema alignment and explicit invalid options.
test('P2-1: options schema documents default and explicit invalid options return MISSING_REQUIRED_EVIDENCE', () => {
  const schema = getPrReviewSchema().json_schema;
  assert.equal(schema.required.includes('options'), false);
  assert.deepEqual(
    schema.properties.options.default,
    DEFAULT_PR_REVIEW_OPTIONS.map((option) => ({ ...option })),
  );
  assert.match(schema.properties.options.description, /omit|optional/i);

  const omitted = compilePrReviewInput(baseInput());
  assert.equal(omitted.ok, true);
  assert.deepEqual(
    omitted.request.options.map((option) => option.id),
    ['approve_merge', 'hold'],
  );

  const invalidOptions = [
    [],
    null,
    'nope',
    [{ id: 'only', label: 'Only' }],
    [
      { id: 'a', label: '' },
      { id: 'b', label: 'B' },
    ],
    [
      { id: 'a', label: 'A' },
      { id: 'a', label: 'Duplicate' },
    ],
    Array.from({ length: 5 }, (_, index) => ({
      id: `opt_${index}`,
      label: `Option ${index}`,
    })),
    Object.assign(new Array(2), { 0: { id: 'a', label: 'A' } }),
  ];
  for (const options of invalidOptions) {
    const result = compilePrReviewInput(baseInput({ options }));
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(
      result.code,
      'MISSING_REQUIRED_EVIDENCE',
      `${JSON.stringify(options)}: ${JSON.stringify(result)}`,
    );
    assert.ok(Array.isArray(result.missing) && result.missing.length > 0);
    assert.ok(
      result.missing.every(
        (entry) =>
          typeof entry.field === 'string' &&
          entry.field.startsWith('options') &&
          typeof entry.why === 'string' &&
          typeof entry.hint === 'string',
      ),
      JSON.stringify(result.missing),
    );
  }
});

// P2-2: registry tamper resistance / defensive copies / prototype pollution.
test('P2-2: template registry deep-freezes definitions and isolates mutations', () => {
  const builtIn = getTemplate('pr-review');
  assert.ok(Object.isFrozen(builtIn));
  assert.throws(() => {
    builtIn.name = 'hacked';
  }, TypeError);
  assert.throws(() => {
    builtIn.compile = () => ({ ok: false });
  }, TypeError);
  assert.equal(getTemplate('pr-review').name, 'pr-review');
  assert.equal(typeof getTemplate('pr-review').compile, 'function');

  const names = listTemplates();
  names.push('evil');
  assert.equal(listTemplates().includes('evil'), false);

  const schema = builtIn.getSchema();
  schema.json_schema.properties.pr.title = 'hacked';
  schema.minimal_example.pr.repo = 'hacked';
  const fresh = getTemplate('pr-review').getSchema();
  assert.notEqual(fresh.json_schema.properties.pr.title, 'hacked');
  assert.notEqual(fresh.minimal_example.pr.repo, 'hacked');
  assert.equal(Object.isFrozen(PR_REVIEW_JSON_SCHEMA), true);
  assert.equal(Object.isFrozen(PR_REVIEW_JSON_SCHEMA.properties), true);

  const def = {
    name: 'tamper-proof-template',
    compile(input) {
      return { ok: true, template: 'tamper-proof-template', input };
    },
    metadata: { nested: { flag: true } },
  };
  const registered = registerTemplate(def);
  def.compile = () => ({ ok: false, template: 'hacked' });
  def.metadata.nested.flag = false;
  assert.equal(Object.isFrozen(registered), true);
  assert.equal(Object.isFrozen(getTemplate('tamper-proof-template')), true);
  assert.equal(Object.isFrozen(getTemplate('tamper-proof-template').metadata), true);
  assert.equal(Object.isFrozen(getTemplate('tamper-proof-template').metadata.nested), true);
  assert.equal(getTemplate('tamper-proof-template').compile({ a: 1 }).ok, true);
  assert.equal(getTemplate('tamper-proof-template').metadata.nested.flag, true);

  const polluted = { name: 'proto-pollution-template', compile() {} };
  Object.defineProperty(polluted, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  assert.throws(() => registerTemplate(polluted), TemplateRegistryError);
  assert.equal({}.polluted, undefined);

  const constructorPollution = JSON.parse(
    '{"name":"constructor-pollution","constructor":{"prototype":{"polluted":true}}}',
  );
  constructorPollution.compile = () => ({ ok: true });
  assert.throws(() => registerTemplate(constructorPollution), TemplateRegistryError);
  assert.equal({}.polluted, undefined);
});

// P2-3: sparse array holes must be rejected in blocks and pr-review arrays.
test('P2-3: sparse arrays are rejected in blocks and pr-review inputs', () => {
  assert.equal(validateBlocks(new Array(2)).ok, false);
  const sparseTop = [{ type: 'divider' }];
  sparseTop[2] = { type: 'divider' };
  const topResult = validateBlocks(sparseTop);
  assert.equal(topResult.ok, false);
  assert.ok(topResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'));
  assert.throws(() => renderBlocksToElements(sparseTop), BlocksValidationError);

  const sparseNested = Object.assign(new Array(2), {
    0: { type: 'summary', markdown: 'ok' },
  });
  const nestedResult = validateBlocks([
    { type: 'collapsible', title: 'T', blocks: sparseNested },
  ]);
  assert.equal(nestedResult.ok, false);
  assert.ok(nestedResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'));

  const sparseChecks = Object.assign(new Array(2), {
    0: { name: 'unit', status: 'passed' },
  });
  const checksResult = compilePrReviewInput(baseInput({ checks: sparseChecks }));
  assert.equal(checksResult.ok, false);
  assert.equal(checksResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(checksResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'));

  const sparseRisks = Object.assign(new Array(2), { 1: 'risk' });
  const risksResult = compilePrReviewInput(baseInput({ risks: sparseRisks }));
  assert.equal(risksResult.ok, false);
  assert.ok(risksResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'));

  const sparseImages = Object.assign(new Array(2), {
    0: { img_key: 'img_v2_ok' },
  });
  const imagesResult = compilePrReviewInput(baseInput({ images: sparseImages }));
  assert.equal(imagesResult.ok, false);
  assert.equal(imagesResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(imagesResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'));

  const sparseTables = Object.assign(new Array(2), {
    0: {
      columns: [{ name: 'k', display_name: 'K' }],
      rows: [{ k: 'v' }],
    },
  });
  const tablesResult = compilePrReviewInput(baseInput({ tables: sparseTables }));
  assert.equal(tablesResult.ok, false);
  assert.equal(tablesResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(tablesResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'));
});

// P2-4: C1 control characters rejected alongside C0.
test('P2-4: C0 and C1 control characters are rejected across blocks and pr-review', () => {
  const blockCases = [
    [null, 'summary', { markdown: 'ok\u0085' }],
    [null, 'callout', { markdown: 'ok', title: 't\u009b' }],
    [null, 'callout', { markdown: 'm\u009f' }],
    [
      null,
      'collapsible',
      { title: 'T', markdown: 'm\u0080' },
    ],
    [null, 'image', { img_key: 'img_v2_ok', alt: 'a\u009c' }],
  ];
  for (const [, type, fields] of blockCases) {
    const result = validateBlocks([{ type, ...fields }]);
    assert.equal(result.ok, false, JSON.stringify(fields));
    assert.ok(
      result.errors.some(
        (entry) =>
          entry.code === 'INVALID_CONTENT' &&
          /control characters/.test(entry.message),
      ),
      JSON.stringify(result.errors),
    );
  }

  const tableC1 = validateBlocks([
    {
      type: 'table',
      table: {
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v\u0085' }],
      },
    },
  ]);
  assert.equal(tableC1.ok, false);

  const verdict = compilePrReviewInput(
    baseInput({ verdict_summary: 'bad\u0085summary' }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(verdict.missing.some((entry) => entry.field === 'verdict_summary'));

  const source = compilePrReviewInput(baseInput({ source_bot: 'bot\u009b' }));
  assert.equal(source.ok, false);
  assert.equal(source.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(source.missing.some((entry) => entry.field === 'source_bot'));

  const optionalCases = [
    [{ review: { status: 'approved', summary: 'r\u0085' } }, 'review.summary'],
    [{ diff_summary: 'd\u009b' }, 'diff_summary'],
    [{ evidence_markdown: 'e\u0080' }, 'evidence_markdown'],
    [{ risks: ['risk\u0085'] }, 'risks[0]'],
    [{ checks: [{ name: 'n\u0085', status: 'passed' }] }, 'checks[0].name'],
    [{ checks: [{ name: 'n', status: 'passed', detail: 'd\u009c' }] }, 'checks[0].detail'],
  ];
  for (const [overrides, field] of optionalCases) {
    const result = compilePrReviewInput(baseInput(overrides));
    assert.equal(result.ok, false, field);
    assert.equal(result.code, 'INVALID_TEMPLATE_INPUT', field);
    assert.ok(
      result.errors.some((entry) => entry.field === field),
      `${field}: ${JSON.stringify(result.errors)}`,
    );
  }

  // Shared protocol/table validators reject C1 too.
  assert.equal(
    validateDecisionRequest({
      request_id: 'req_c1_1',
      source_bot: 'router',
      kind: 'approval',
      title: 't\u0085',
      summary: 'ok',
    }).ok,
    false,
  );
  assert.equal(
    validateTableSpec({
      columns: [{ name: 'k', display_name: 'K' }],
      rows: [{ k: 'v\u0085' }],
    }).ok,
    false,
  );
});

// P2-5: unknown --template returns structured JSON in every mode.
test('P2-5: unknown --template returns structured UNKNOWN_TEMPLATE JSON for schema/dry-run/send modes', () => {
  const invocations = [
    ['--template', 'ghost', '--schema'],
    [
      '--template',
      'ghost',
      '--request',
      'examples/pr-review-request.json',
      '--dry-run',
      '--json',
    ],
    [
      '--template',
      'ghost',
      '--request',
      'examples/pr-review-request.json',
      '--chat-id',
      'oc_test_chat',
      '--json',
    ],
  ];
  for (const args of invocations) {
    const result = runCli(args);
    assert.notEqual(result.status, 0, args.join(' '));
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed, {
      ok: false,
      code: 'UNKNOWN_TEMPLATE',
      template: 'ghost',
      available_templates: ['contract-change', 'execution-blocked', 'info-request', 'pr-review', 'release-approval', 'resource-coordination', 'risk-authorization', 'tech-decision'],
    });
    assert.equal(/\n\s+at\s/.test(`${result.stdout}\n${result.stderr}`), false);
  }
});

// P2-6: BLOCKS_SCHEMA.$defs.tableSpec stays aligned with table-card runtime.
test('P2-6: BLOCKS_SCHEMA tableSpec matches table-card runtime fields', () => {
  const tableSpec = BLOCKS_SCHEMA.$defs.tableSpec;
  assert.equal(tableSpec.type, 'object');
  assert.equal(tableSpec.additionalProperties, false);
  assert.deepEqual(tableSpec.required, ['columns', 'rows']);
  assert.deepEqual(Object.keys(tableSpec.properties).sort(), [
    'columns',
    'freeze_first_column',
    'mode',
    'page_size',
    'row_height',
    'row_max_height',
    'rows',
    'title',
    'wide_image',
  ]);

  const columns = tableSpec.properties.columns;
  assert.equal(columns.minItems, 1);
  assert.equal(columns.items.additionalProperties, false);
  assert.deepEqual(Object.keys(columns.items.properties).sort(), [
    'data_type',
    'display_name',
    'horizontal_align',
    'name',
    'width',
  ]);
  assert.deepEqual(columns.items.properties.data_type.enum, [
    'text',
    'lark_md',
    'number',
    'markdown',
    'options',
  ]);
  assert.deepEqual(columns.items.properties.horizontal_align.enum, [
    'left',
    'center',
    'right',
  ]);
  assert.equal(tableSpec.properties.page_size.minimum, 1);
  assert.equal(tableSpec.properties.page_size.maximum, 10);
  assert.equal(tableSpec.properties.page_size.default, 10);
  assert.deepEqual(tableSpec.properties.row_height.anyOf[0].enum, [
    'low',
    'middle',
    'high',
    'auto',
    'medium',
  ]);
  assert.equal(
    tableSpec.properties.row_height.anyOf[1].pattern,
    '^(?:3[2-9]|[4-9]\\d|1[01]\\d|12[0-4])px$',
  );
  assert.equal(tableSpec.properties.row_height.default, 'auto');
  assert.equal(tableSpec.properties.row_max_height.type, 'string');
  assert.equal(
    tableSpec.properties.row_max_height.pattern,
    '^(?:3[2-9]|[4-9]\\d|[1-9]\\d{2})px$',
  );
  assert.equal('default' in tableSpec.properties.row_max_height, false);
  assert.equal(tableSpec.properties.freeze_first_column.type, 'boolean');
  assert.deepEqual(tableSpec.properties.mode.enum, [
    'auto',
    'native_table',
    'kv_cards',
    'wide_fallback',
  ]);

  const wideImage = tableSpec.properties.wide_image;
  assert.equal(wideImage.type, 'object');
  assert.equal(wideImage.additionalProperties, false);
  assert.deepEqual(wideImage.required, ['img_key']);
  assert.deepEqual(Object.keys(wideImage.properties).sort(), ['alt', 'img_key']);

  // Every runtime supported TableSpec field is accepted by the schema shape
  // and by renderBlocksToElements, including wide_image.
  const table = {
    title: 'Wide table',
    columns: [
      { name: 'service', display_name: '服务', width: '120px' },
      {
        name: 'p95',
        display_name: 'P95',
        data_type: 'number',
        horizontal_align: 'right',
      },
    ],
    rows: [
      { service: 'api', p95: 128 },
      { service: 'worker', p95: 340 },
    ],
    page_size: 3,
    row_height: 'medium',
    mode: 'wide_fallback',
    wide_image: { img_key: 'img_v2_wide_1', alt: '宽表截图' },
  };
  assert.equal(validateTableSpec(table).ok, true);
  const elements = renderBlocksToElements([{ type: 'table', table }]);
  assert.equal(collectByTag(elements, 'img').length, 1);
  assert.equal(collectByTag(elements, 'img')[0].img_key, 'img_v2_wide_1');
});
