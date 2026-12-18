import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { validateBlocks } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  renderTableCard,
  validateTableSpec,
} from '../src/table-card.mjs';
import {
  compilePrReviewInput,
  getTemplate,
  registerTemplate,
} from '../src/index.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BIN = path.join(ROOT, 'bin', 'agent-lark-send.mjs');

function baseInput(overrides = {}) {
  return {
    request_id: 'req_round2_1',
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

function baseProtocolRequest(overrides = {}) {
  return {
    request_id: 'req_round2_protocol',
    source_bot: 'router',
    kind: 'approval',
    title: 'Review approval',
    summary: 'Summary text',
    ...overrides,
  };
}

function baseTable(overrides = {}) {
  return {
    columns: [{ name: 'k', display_name: 'K' }],
    rows: [{ k: 'v' }],
    ...overrides,
  };
}

function sparseOptions() {
  const options = [];
  options[0] = { id: 'a', label: 'A' };
  options[2] = { id: 'b', label: 'B' };
  return options;
}

function sparseImages() {
  const images = [];
  images[0] = { img_key: 'img_v2_one' };
  images[2] = { img_key: 'img_v2_two' };
  return images;
}

function sparseTables() {
  const tables = [];
  tables[0] = baseTable();
  tables[2] = baseTable();
  return tables;
}

function sparseColumns() {
  const columns = [];
  columns[0] = { name: 'k', display_name: 'K' };
  columns[2] = { name: 'v', display_name: 'V' };
  return columns;
}

function sparseRows() {
  const rows = [];
  rows[0] = { k: 'a' };
  rows[2] = { k: 'b' };
  return rows;
}

function sparsePills() {
  const pills = [];
  pills[0] = { text: 'A' };
  pills[2] = { text: 'B' };
  return pills;
}

function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {},
  });
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-round2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Round2-1: pr.url and review.url reject backslashes', () => {
  for (const url of [
    'https://github.com/acme/service/pull/7\\files',
    'https:\\github.com\\acme\\service\\pull\\7',
    'https://github.com/acme/service/pull/7\\)',
  ]) {
    const prResult = compilePrReviewInput(
      baseInput({ pr: { ...baseInput().pr, url } }),
    );
    assert.equal(prResult.ok, false, url);
    assert.equal(prResult.code, 'MISSING_REQUIRED_EVIDENCE', url);
    assert.ok(
      prResult.missing.some((entry) => entry.field === 'pr.url'),
      `${url}: ${JSON.stringify(prResult.missing)}`,
    );

    const reviewResult = compilePrReviewInput(
      baseInput({ review: { status: 'approved', url } }),
    );
    assert.equal(reviewResult.ok, false, url);
    assert.equal(reviewResult.code, 'INVALID_TEMPLATE_INPUT', url);
    assert.ok(
      reviewResult.errors.some(
        (entry) => entry.field === 'review.url' && entry.code === 'INVALID_URL',
      ),
      `${url}: ${JSON.stringify(reviewResult.errors)}`,
    );
  }
});

test('Round2-2: sparse arrays and nested sparse arrays are rejected everywhere', () => {
  const protocolOptions = validateDecisionRequest(
    baseProtocolRequest({ options: sparseOptions() }),
  );
  assert.equal(protocolOptions.ok, false);
  assert.ok(
    protocolOptions.errors.some(
      (entry) => entry.code === 'SPARSE_ARRAY' && entry.path === '$.options[1]',
    ),
    JSON.stringify(protocolOptions.errors),
  );

  const protocolImages = validateDecisionRequest(
    baseProtocolRequest({ images: sparseImages() }),
  );
  assert.equal(protocolImages.ok, false);
  assert.ok(
    protocolImages.errors.some(
      (entry) => entry.code === 'SPARSE_ARRAY' && entry.path === '$.images[1]',
    ),
    JSON.stringify(protocolImages.errors),
  );

  const protocolTables = validateDecisionRequest(
    baseProtocolRequest({ tables: sparseTables() }),
  );
  assert.equal(protocolTables.ok, false);
  assert.ok(
    protocolTables.errors.some(
      (entry) => entry.code === 'SPARSE_ARRAY' && entry.path === '$.tables[1]',
    ),
    JSON.stringify(protocolTables.errors),
  );

  const sparseColumnsSpec = validateTableSpec(
    baseTable({ columns: sparseColumns() }),
  );
  assert.equal(sparseColumnsSpec.ok, false);
  assert.ok(
    sparseColumnsSpec.errors.some(
      (entry) => entry.code === 'SPARSE_ARRAY' && entry.path === '$.columns[1]',
    ),
    JSON.stringify(sparseColumnsSpec.errors),
  );

  const sparseRowsSpec = validateTableSpec(baseTable({ rows: sparseRows() }));
  assert.equal(sparseRowsSpec.ok, false);
  assert.ok(
    sparseRowsSpec.errors.some(
      (entry) => entry.code === 'SPARSE_ARRAY' && entry.path === '$.rows[1]',
    ),
    JSON.stringify(sparseRowsSpec.errors),
  );

  const sparsePillsSpec = validateTableSpec({
    columns: [{ name: 'k', display_name: 'K', data_type: 'options' }],
    rows: [{ k: sparsePills() }],
  });
  assert.equal(sparsePillsSpec.ok, false);
  assert.ok(
    sparsePillsSpec.errors.some(
      (entry) =>
        entry.code === 'SPARSE_ARRAY' &&
        entry.path === '$.rows[0].k[1]',
    ),
    JSON.stringify(sparsePillsSpec.errors),
  );

  const protocolNestedColumns = validateDecisionRequest(
    baseProtocolRequest({
      tables: [baseTable({ columns: sparseColumns() })],
    }),
  );
  assert.equal(protocolNestedColumns.ok, false);
  assert.ok(
    protocolNestedColumns.errors.some(
      (entry) =>
        entry.code === 'SPARSE_ARRAY' &&
        entry.path === '$.tables[0].columns[1]',
    ),
    JSON.stringify(protocolNestedColumns.errors),
  );

  const protocolNestedRows = validateDecisionRequest(
    baseProtocolRequest({ tables: [baseTable({ rows: sparseRows() })] }),
  );
  assert.equal(protocolNestedRows.ok, false);
  assert.ok(
    protocolNestedRows.errors.some(
      (entry) =>
        entry.code === 'SPARSE_ARRAY' && entry.path === '$.tables[0].rows[1]',
    ),
    JSON.stringify(protocolNestedRows.errors),
  );

  for (const table of [
    baseTable({ columns: sparseColumns() }),
    baseTable({ rows: sparseRows() }),
    {
      columns: [{ name: 'k', display_name: 'K', data_type: 'options' }],
      rows: [{ k: sparsePills() }],
    },
  ]) {
    const prResult = compilePrReviewInput(baseInput({ tables: [table] }));
    assert.equal(prResult.ok, false);
    assert.equal(prResult.code, 'INVALID_TEMPLATE_INPUT');
    assert.ok(
      prResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'),
      JSON.stringify(prResult.errors),
    );

    const blockResult = validateBlocks([{ type: 'table', table }]);
    assert.equal(blockResult.ok, false);
    assert.ok(
      blockResult.errors.some((entry) => entry.code === 'SPARSE_ARRAY'),
      JSON.stringify(blockResult.errors),
    );
  }
});

test('Round2-3: C1 control characters are rejected for goal_id, item_id and table card title/subtitle', () => {
  for (const [field, value] of [
    ['goal_id', 'goal\u0085'],
    ['item_id', 'item\u009f'],
  ]) {
    const protocolResult = validateDecisionRequest(
      baseProtocolRequest({ [field]: value }),
    );
    assert.equal(protocolResult.ok, false, field);
    assert.ok(
      protocolResult.errors.some(
        (entry) =>
          entry.path === `$.${field}` && entry.code === 'INVALID_CONTENT',
      ),
      `${field}: ${JSON.stringify(protocolResult.errors)}`,
    );

    const prResult = compilePrReviewInput(baseInput({ [field]: value }));
    assert.equal(prResult.ok, false, field);
    assert.equal(prResult.code, 'INVALID_TEMPLATE_INPUT', field);
    assert.ok(
      prResult.errors.some((entry) => entry.field === field),
      `${field}: ${JSON.stringify(prResult.errors)}`,
    );
  }

  const spec = baseTable();
  assert.throws(
    () => renderTableCard(spec, { title: 'bad\u0085title' }),
    RangeError,
  );
  assert.throws(
    () => renderTableCard(spec, { subtitle: 'bad\u009bsubtitle' }),
    RangeError,
  );
  const card = renderTableCard(spec, { title: 'OK', subtitle: 'Fine' });
  assert.equal(card.header.title.content, 'OK');
});

test('Round2-4: registry wraps template functions in frozen isolated functions', () => {
  const source = {
    name: 'wrap-function-template',
    compile(input) {
      return { ok: true, template: 'wrap-function-template', input };
    },
    validate(input) {
      return { ok: true, input };
    },
    getSchema() {
      return { template: 'wrap-function-template' };
    },
  };
  const registered = registerTemplate(source);
  assert.notEqual(registered.compile, source.compile);
  assert.notEqual(registered.validate, source.validate);
  assert.notEqual(registered.getSchema, source.getSchema);

  for (const method of ['compile', 'validate', 'getSchema']) {
    assert.equal(Object.isFrozen(registered[method]), true, method);
    assert.equal(
      Object.isFrozen(getTemplate('wrap-function-template')[method]),
      true,
      method,
    );
  }

  assert.deepEqual(registered.compile({ a: 1 }), {
    ok: true,
    template: 'wrap-function-template',
    input: { a: 1 },
  });
  assert.deepEqual(registered.validate({ a: 1 }), { ok: true, input: { a: 1 } });
  assert.deepEqual(registered.getSchema(), {
    template: 'wrap-function-template',
  });

  assert.throws(() => {
    registered.compile.polluted = true;
  }, TypeError);
  assert.throws(() => {
    getTemplate('wrap-function-template').validate.polluted = true;
  }, TypeError);
  assert.equal(source.compile.polluted, undefined);
  assert.equal(getTemplate('wrap-function-template').compile.polluted, undefined);

  source.compile.afterRegistration = true;
  assert.equal(
    getTemplate('wrap-function-template').compile.afterRegistration,
    undefined,
  );

  const builtIn = getTemplate('pr-review');
  assert.equal(Object.isFrozen(builtIn.compile), true);
  assert.equal(Object.isFrozen(builtIn.validate), true);
  assert.equal(Object.isFrozen(builtIn.getSchema), true);
});

test('Round2-5: unknown --template fails before reading request file or stdin', (t) => {
  const dir = tmpDir(t);
  const missingFile = path.join(dir, 'does-not-exist.json');
  const expected = {
    ok: false,
    code: 'UNKNOWN_TEMPLATE',
    template: 'ghost',
    available_templates: ['contract-change', 'execution-blocked', 'info-request', 'pr-review', 'release-approval', 'resource-coordination', 'risk-authorization', 'tech-decision'],
  };

  for (const args of [
    ['--template', 'ghost', '--request', missingFile, '--dry-run', '--json'],
    [
      '--template',
      'ghost',
      '--request',
      missingFile,
      '--chat-id',
      'oc_test_chat',
      '--json',
    ],
  ]) {
    const result = runCli(args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.deepEqual(JSON.parse(result.stdout), expected, args.join(' '));
    assert.equal(/Request file not found|Cannot read request/.test(result.stderr), false);
  }

  const stdinResult = spawnSync(
    process.execPath,
    [
      BIN,
      '--template',
      'ghost',
      '--request',
      '-',
      '--dry-run',
      '--json',
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {},
      input: '{not valid json',
    },
  );
  assert.notEqual(stdinResult.status, 0);
  assert.deepEqual(JSON.parse(stdinResult.stdout), expected);
  assert.equal(/not valid JSON/.test(stdinResult.stderr), false);
});
