import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileContractChangeInput,
  getContractChangeSchema,
  validateContractChangeInput,
} from '../src/templates/contract-change.mjs';
import {
  compileTechDecisionInput,
  getTechDecisionSchema,
  validateTechDecisionInput,
} from '../src/templates/tech-decision.mjs';
import {
  compilePrReviewInput,
  getPrReviewSchema,
  validateTemplateInput as validatePrReviewInput,
  PR_REVIEW_MINIMAL_EXAMPLE,
} from '../src/templates/pr-review.mjs';
import {
  CONTRACT_CHANGE_MINIMAL_EXAMPLE,
} from '../src/templates/contract-change.mjs';
import {
  TECH_DECISION_MINIMAL_EXAMPLE,
} from '../src/templates/tech-decision.mjs';
import { sanitizeTemplateUrl } from '../src/templates/sanitize.mjs';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test('Round1 F1: structured URL sanitizer reconciles configured secrets after serialization and marker conversion', () => {
  const hostSecret = 'example.com';
  const serialized = sanitizeTemplateUrl(
    'https://EXAMPLE.COM/?token=x',
    [hostSecret],
  );
  assert.equal(serialized.includes(hostSecret), false, serialized);
  assert.equal(serialized, 'https://REDACTED/');
  assert.doesNotThrow(() => new URL(serialized));
  assert.equal(new URL(serialized).protocol, 'https:');

  const markerOverlap = sanitizeTemplateUrl(
    'https://x.test/p?q=RED',
    ['RED'],
  );
  assert.equal(markerOverlap.includes('RED'), false, markerOverlap);
  assert.equal(/^https?:\/\//i.test(markerOverlap), false, markerOverlap);
});

test('Round1 F2: URL control characters are not stripped or percent-encoded into valid values', () => {
  for (const control of [
    '\u0000',
    '\r',
    '\n',
    '\t',
    '\u007f',
    '\u0085',
    '\u009f',
  ]) {
    const input = `https://user:pass@example.test/?token=x&p=a${control}b`;
    const out = sanitizeTemplateUrl(input, []);
    const hasControl = /[\u0000-\u001f\u007f-\u009f]/.test(out);
    assert.equal(
      hasControl || out === '[REDACTED]',
      true,
      `${JSON.stringify(control)} => ${JSON.stringify(out)}`,
    );
    assert.equal(out.includes('%00'), false, out);
  }

  const controlWithMarkerSecret = sanitizeTemplateUrl(
    'https://user:pass@example.test/?token=RED&p=a\u0000b',
    ['RED'],
  );
  assert.equal(controlWithMarkerSecret.includes('RED'), false, controlWithMarkerSecret);

  const badUrl = 'https://user:pass@example.test/?token=x&p=a\u0000b';
  const contractInput = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  contractInput.contract.url = badUrl;
  const contractResult = compileContractChangeInput(contractInput);
  assert.equal(contractResult.ok, false);
  assert.ok(
    contractResult.errors.some(
      (entry) => entry.field === 'contract.url' && entry.code === 'INVALID_URL',
    ),
  );

  const techInput = clone(TECH_DECISION_MINIMAL_EXAMPLE);
  techInput.decision.url = badUrl;
  const techResult = compileTechDecisionInput(techInput);
  assert.equal(techResult.ok, false);
  assert.ok(
    techResult.errors.some(
      (entry) => entry.field === 'decision.url' && entry.code === 'INVALID_URL',
    ),
  );

  const prInput = clone(PR_REVIEW_MINIMAL_EXAMPLE);
  prInput.pr.url = badUrl;
  prInput.review = { status: 'approved', url: badUrl };
  const prResult = compilePrReviewInput(prInput);
  assert.equal(prResult.ok, false);
  assert.ok(prResult.missing.some((entry) => entry.field === 'pr.url'));
  assert.ok(
    prResult.errors.some(
      (entry) => entry.field === 'review.url' && entry.code === 'INVALID_URL',
    ),
  );

  for (const control of ['\u0000', '\r', '\n', '\t', '\u007f', '\u0085', '\u009f']) {
    const input = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
    input.contract.url = `https://example.test/a?p=x${control}y`;
    const result = compileContractChangeInput(input);
    assert.equal(result.ok, false, JSON.stringify(control));
  }
});

test('Round1 F3: protocol-derived template diagnostics do not echo unknown keys or input values', () => {
  const rawKey = 'surprise_key_9f3a';
  const privateId = 'private-business-id';
  const privateColumn = 'private-column-name';

  const imagesInput = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  imagesInput.images = [{ img_key: 'img_ok', [rawKey]: 'x' }];
  const imagesResult = compileContractChangeInput(imagesInput);
  assert.equal(imagesResult.ok, false);
  assert.ok(
    imagesResult.errors.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.field === 'images[0]',
    ),
    JSON.stringify(imagesResult.errors),
  );
  assert.equal(JSON.stringify(imagesResult).includes(rawKey), false);

  const optionsInput = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  optionsInput.options = [
    { id: 'opt_a', label: 'A', [rawKey]: true },
    { id: 'opt_b', label: 'B' },
  ];
  const optionsResult = compileContractChangeInput(optionsInput);
  assert.equal(optionsResult.ok, false);
  assert.ok(
    optionsResult.errors.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.field === 'options[0]',
    ),
    JSON.stringify(optionsResult.errors),
  );
  assert.equal(JSON.stringify(optionsResult).includes(rawKey), false);

  const tableInput = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  tableInput.tables = [
    {
      title: 'T',
      [rawKey]: true,
      columns: [{ name: 'c', display_name: 'C', [rawKey]: true }],
      rows: [{ c: 'v' }],
    },
  ];
  const tableResult = compileContractChangeInput(tableInput);
  assert.equal(tableResult.ok, false);
  const unknownPaths = tableResult.errors
    .filter((entry) => entry.code === 'UNKNOWN_FIELD')
    .map((entry) => entry.field);
  assert.ok(unknownPaths.includes('tables[0]'), JSON.stringify(unknownPaths));
  assert.ok(
    unknownPaths.includes('tables[0].columns[0]'),
    JSON.stringify(unknownPaths),
  );
  assert.equal(JSON.stringify(tableResult).includes(rawKey), false);

  const rowInput = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  rowInput.tables = [
    {
      title: 'T',
      columns: [{ name: 'c', display_name: 'C' }],
      rows: [{ c: 'v', [rawKey]: 'x' }],
    },
  ];
  const rowResult = compileContractChangeInput(rowInput);
  assert.equal(rowResult.ok, false);
  assert.ok(
    rowResult.errors.some(
      (entry) =>
        entry.code === 'UNKNOWN_FIELD' && entry.field === 'tables[0].rows[0]',
    ),
    JSON.stringify(rowResult.errors),
  );
  assert.equal(JSON.stringify(rowResult).includes(rawKey), false);

  const duplicateOptions = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  duplicateOptions.options = [
    { id: privateId, label: 'A' },
    { id: privateId, label: 'B' },
  ];
  const duplicateOptionsResult = compileContractChangeInput(duplicateOptions);
  assert.equal(duplicateOptionsResult.ok, false);
  assert.ok(
    duplicateOptionsResult.errors.some(
      (entry) =>
        entry.code === 'DUPLICATE_OPTION_ID' && entry.field === 'options[1].id',
    ),
    JSON.stringify(duplicateOptionsResult.errors),
  );
  assert.equal(
    JSON.stringify(duplicateOptionsResult).includes(privateId),
    false,
  );

  const duplicateColumns = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  duplicateColumns.tables = [
    {
      title: 'T',
      columns: [
        { name: privateColumn, display_name: 'A' },
        { name: privateColumn, display_name: 'B' },
      ],
      rows: [{ [privateColumn]: 'v' }],
    },
  ];
  const duplicateColumnsResult = compileContractChangeInput(duplicateColumns);
  assert.equal(duplicateColumnsResult.ok, false);
  assert.ok(
    duplicateColumnsResult.errors.some(
      (entry) => entry.code === 'DUPLICATE_COLUMN_NAME',
    ),
    JSON.stringify(duplicateColumnsResult.errors),
  );
  assert.equal(
    JSON.stringify(duplicateColumnsResult).includes(privateColumn),
    false,
  );

  const techInput = clone(TECH_DECISION_MINIMAL_EXAMPLE);
  techInput.images = [{ img_key: 'img_ok', [rawKey]: 'x' }];
  techInput.options = [
    { id: privateId, label: 'A' },
    { id: privateId, label: 'B' },
  ];
  const techResult = compileTechDecisionInput(techInput);
  assert.equal(techResult.ok, false);
  assert.ok(
    techResult.errors.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.field === 'images[0]',
    ),
    JSON.stringify(techResult.errors),
  );
  assert.equal(JSON.stringify(techResult).includes(rawKey), false);
  assert.equal(JSON.stringify(techResult).includes(privateId), false);

  const prInput = clone(PR_REVIEW_MINIMAL_EXAMPLE);
  prInput.options = [
    { id: privateId, label: 'A' },
    { id: privateId, label: 'B' },
  ];
  prInput.images = [{ img_key: 'img_ok', [rawKey]: 'x' }];
  const prResult = compilePrReviewInput(prInput);
  assert.equal(prResult.ok, false);
  assert.equal(JSON.stringify(prResult).includes(privateId), false);
  assert.equal(JSON.stringify(prResult).includes(rawKey), false);

  const prNestedInput = clone(PR_REVIEW_MINIMAL_EXAMPLE);
  prNestedInput.pr[rawKey] = 'x';
  prNestedInput.ci_status[rawKey] = 'x';
  prNestedInput.review = { status: 'approved', [rawKey]: 'x' };
  prNestedInput.checks = [{ name: 'unit', status: 'passed', [rawKey]: 'x' }];
  const prNestedResult = compilePrReviewInput(prNestedInput);
  assert.equal(prNestedResult.ok, false);
  const prUnknownFields = (prNestedResult.errors ?? [])
    .filter((entry) => entry.code === 'UNKNOWN_FIELD')
    .map((entry) => entry.field);
  assert.ok(prUnknownFields.includes('pr'), JSON.stringify(prUnknownFields));
  assert.ok(
    prUnknownFields.includes('ci_status'),
    JSON.stringify(prUnknownFields),
  );
  assert.ok(prUnknownFields.includes('review'), JSON.stringify(prUnknownFields));
  assert.ok(
    prUnknownFields.includes('checks[0]'),
    JSON.stringify(prUnknownFields),
  );
  assert.equal(JSON.stringify(prNestedResult).includes(rawKey), false);
});

test('Round1 F4: sanitized getSchema minimal examples compile for every built-in template', () => {
  const cases = [
    {
      name: 'contract-change',
      getSchema: getContractChangeSchema,
      validate: validateContractChangeInput,
      compile: compileContractChangeInput,
      secret: 'agent',
    },
    {
      name: 'contract-change',
      getSchema: getContractChangeSchema,
      validate: validateContractChangeInput,
      compile: compileContractChangeInput,
      secret: 'JustinIanAI/agent-lark-ui',
    },
    {
      name: 'contract-change',
      getSchema: getContractChangeSchema,
      validate: validateContractChangeInput,
      compile: compileContractChangeInput,
      secret: 'scene-templates',
    },
    {
      name: 'contract-change',
      getSchema: getContractChangeSchema,
      validate: validateContractChangeInput,
      compile: compileContractChangeInput,
      secret: CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract.revision,
    },
    {
      name: 'tech-decision',
      getSchema: getTechDecisionSchema,
      validate: validateTechDecisionInput,
      compile: compileTechDecisionInput,
      secret: 'TD-001',
    },
    {
      name: 'tech-decision',
      getSchema: getTechDecisionSchema,
      validate: validateTechDecisionInput,
      compile: compileTechDecisionInput,
      secret: 'agent',
    },
    {
      name: 'tech-decision',
      getSchema: getTechDecisionSchema,
      validate: validateTechDecisionInput,
      compile: compileTechDecisionInput,
      secret: 'Domain-separated sanitizer',
    },
    {
      name: 'pr-review',
      getSchema: getPrReviewSchema,
      validate: validatePrReviewInput,
      compile: compilePrReviewInput,
      secret: 'passed',
    },
    {
      name: 'pr-review',
      getSchema: getPrReviewSchema,
      validate: validatePrReviewInput,
      compile: compilePrReviewInput,
      secret: 'agent',
    },
    {
      name: 'pr-review',
      getSchema: getPrReviewSchema,
      validate: validatePrReviewInput,
      compile: compilePrReviewInput,
      secret: PR_REVIEW_MINIMAL_EXAMPLE.pr.head_sha,
    },
    {
      name: 'pr-review',
      getSchema: getPrReviewSchema,
      validate: validatePrReviewInput,
      compile: compilePrReviewInput,
      secret: 'pr-reviewer',
    },
  ];

  for (const item of cases) {
    const schema = item.getSchema({ secrets: [item.secret] });
    assert.equal(
      JSON.stringify(schema).includes(item.secret),
      false,
      `${item.name}/${item.secret} leaked`,
    );
    assert.equal(
      item.validate(schema.minimal_example, { secrets: [item.secret] }).ok,
      true,
      `${item.name}/${item.secret} validate`,
    );
    assert.equal(
      item.compile(schema.minimal_example, { secrets: [item.secret] }).ok,
      true,
      `${item.name}/${item.secret} compile`,
    );
    assert.equal(
      item.compile(schema.minimal_example).ok,
      true,
      `${item.name}/${item.secret} compile without context`,
    );
  }
});
