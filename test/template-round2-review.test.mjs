import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileContractChangeInput,
  getContractChangeSchema,
  validateContractChangeInput,
  CONTRACT_CHANGE_MINIMAL_EXAMPLE,
} from '../src/templates/contract-change.mjs';
import {
  compileTechDecisionInput,
  getTechDecisionSchema,
  validateTechDecisionInput,
  TECH_DECISION_MINIMAL_EXAMPLE,
} from '../src/templates/tech-decision.mjs';
import {
  compilePrReviewInput,
  getPrReviewSchema,
  validateTemplateInput as validatePrReviewInput,
  PR_REVIEW_MINIMAL_EXAMPLE,
} from '../src/templates/pr-review.mjs';
import {
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateSchemaLiteral,
  sanitizeTemplateText,
  sanitizeTemplateUrl,
} from '../src/templates/sanitize.mjs';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test('Round2 R2-1: getSchema never leaks scheme-overlapping secrets and minimal examples compile', () => {
  const cases = [
    {
      name: 'pr-review',
      getSchema: getPrReviewSchema,
      validate: validatePrReviewInput,
      compile: compilePrReviewInput,
    },
    {
      name: 'contract-change',
      getSchema: getContractChangeSchema,
      validate: validateContractChangeInput,
      compile: compileContractChangeInput,
    },
    {
      name: 'tech-decision',
      getSchema: getTechDecisionSchema,
      validate: validateTechDecisionInput,
      compile: compileTechDecisionInput,
    },
  ];

  for (const activeSecret of ['https', 'http']) {
    for (const item of cases) {
      const schema = item.getSchema({ secrets: [activeSecret] });
      assert.equal(
        JSON.stringify(schema).includes(activeSecret),
        false,
        `${item.name}/${activeSecret} leaked`,
      );
      assert.equal(
        item.validate(schema.minimal_example, { secrets: [activeSecret] }).ok,
        true,
        `${item.name}/${activeSecret} validate`,
      );
      assert.equal(
        item.compile(schema.minimal_example, { secrets: [activeSecret] }).ok,
        true,
        `${item.name}/${activeSecret} compile with secrets`,
      );
      assert.equal(
        item.compile(schema.minimal_example).ok,
        true,
        `${item.name}/${activeSecret} compile without context`,
      );
    }
  }

  const prSchema = getPrReviewSchema({ secrets: ['https'] });
  assert.equal(prSchema.minimal_example.pr.url.includes('https'), false);
  assert.match(prSchema.minimal_example.pr.url, /^http:\/\//i);
});

test('Round2 R2-2: free-text, diagnostic, payload and schema scrubbing never re-emits marker-overlapping secrets', () => {
  for (const secret of ['RED', 'REDACTED', '[REDACTED]', 'ACTED]']) {
    const text = `x ${secret} y`;
    const sanitized = sanitizeTemplateText(text, [secret]);
    assert.equal(sanitized.includes(secret), false, `${secret} text => ${sanitized}`);
    assert.equal(
      sanitizeTemplateText(sanitized, [secret]),
      sanitized,
      `${secret} text not stable`,
    );

    const diagnostic = sanitizeTemplateDiagnostic(text, [secret]);
    assert.equal(
      diagnostic.includes(secret),
      false,
      `${secret} diagnostic => ${diagnostic}`,
    );
    assert.equal(
      sanitizeTemplateDiagnostic(diagnostic, [secret]),
      diagnostic,
      `${secret} diagnostic not stable`,
    );

    const payload = sanitizeTemplatePayload({ label: text }, [secret]);
    assert.equal(
      JSON.stringify(payload).includes(secret),
      false,
      `${secret} payload => ${JSON.stringify(payload)}`,
    );

    const literal = sanitizeTemplateSchemaLiteral(text, [secret]);
    assert.equal(
      literal.includes(secret),
      false,
      `${secret} schema literal => ${literal}`,
    );
  }

  // Built-in redaction markers must also obey configured-secret exclusion.
  const builtinText = sanitizeTemplateText('Bearer abc.def.ghi', ['RED']);
  assert.equal(builtinText.includes('RED'), false, builtinText);
  const builtinDiagnostic = sanitizeTemplateDiagnostic(
    'Bearer abc.def.ghi https://x.test/a?token=1',
    ['RED'],
  );
  assert.equal(builtinDiagnostic.includes('RED'), false, builtinDiagnostic);

  const contractInput = clone(CONTRACT_CHANGE_MINIMAL_EXAMPLE);
  contractInput.contract.title = 'RED contract';
  const compiled = compileContractChangeInput(contractInput, { secrets: ['RED'] });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.equal(JSON.stringify(compiled).includes('RED'), false);

  // Boundary overlap between adjacent plain text and a safe marker must not
  // recreate a configured secret.
  const boundary = sanitizeTemplateText('prefixREDsuffix', ['RED', 'x[']);
  assert.equal(boundary.includes('RED'), false, boundary);

  const urlWithMarkerSecret = sanitizeTemplateUrl(
    'https://user:pass@example.test/?token=RED&p=a\u0000b',
    ['RED'],
  );
  assert.equal(urlWithMarkerSecret.includes('RED'), false, urlWithMarkerSecret);
});

test('Round2 R2-3: pr-review top-level unknown field reports $ without raw key echo', () => {
  const rawKey = 'arbitraryUnknownKey_9x';
  const input = clone(PR_REVIEW_MINIMAL_EXAMPLE);
  input[rawKey] = 'x';
  const result = compilePrReviewInput(input);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.field === '$',
    ),
    JSON.stringify(result.errors),
  );
  assert.equal(JSON.stringify(result).includes(rawKey), false);

  const validated = validatePrReviewInput(input);
  assert.equal(validated.ok, false);
  assert.ok(
    validated.errors.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.field === '$',
    ),
    JSON.stringify(validated.errors),
  );
  assert.equal(JSON.stringify(validated).includes(rawKey), false);
});
