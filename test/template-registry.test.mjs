import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_TEMPLATE_NAMES,
  TemplateRegistryError,
  compileTemplate,
  compileTemplateAsync,
  contractChangeTemplate,
  createTemplateCatalog,
  executionBlockedTemplate,
  getContractChangeSchema,
  getTechDecisionSchema,
  getTemplate,
  listTemplates,
  prReviewTemplate,
  releaseApprovalTemplate,
  registerTemplate,
  infoRequestTemplate,
  resourceCoordinationTemplate,
  riskAuthorizationTemplate,
  techDecisionTemplate,
} from '../src/index.mjs';

test('built-in template names and global registry expose eight built-ins', () => {
  assert.equal(Object.isFrozen(BUILTIN_TEMPLATE_NAMES), true);
  assert.deepEqual(BUILTIN_TEMPLATE_NAMES, [
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
  assert.deepEqual(listTemplates(), [
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);

  for (const [name, moduleTemplate, version] of /** @type {any[]} */ ([
    ['pr-review', prReviewTemplate, undefined],
    ['contract-change', contractChangeTemplate, '1.0'],
    ['tech-decision', techDecisionTemplate, '1.0'],
    ['execution-blocked', executionBlockedTemplate, '1.0'],
    ['release-approval', releaseApprovalTemplate, '1.0'],
    ['risk-authorization', riskAuthorizationTemplate, '1.0'],
    ['info-request', infoRequestTemplate, '1.0'],
    ['resource-coordination', resourceCoordinationTemplate, '1.0'],
  ])) {
    const template = getTemplate(name);
    assert.ok(template);
    assert.equal(template.name, name);
    if (version) assert.equal(template.version, version);
    assert.equal(Object.isFrozen(template), true);
    assert.equal(typeof template.compile, 'function');
    assert.equal(typeof template.validate, 'function');
    assert.equal(typeof template.getSchema, 'function');
    assert.notEqual(template.compile, moduleTemplate.compile);
    assert.notEqual(template.getSchema, moduleTemplate.getSchema);
  }
  assert.equal(getTemplate('missing-template'), null);
  assert.equal(getTemplate(/** @type {any} */ (123)), null);
});

test('built-in schemas are available through registry and direct helpers', () => {
  const contract = getTemplate('contract-change').getSchema();
  assert.equal(contract.template, 'contract-change');
  assert.deepEqual(contract, getContractChangeSchema());
  assert.equal(getTemplate('contract-change').compile(contract.minimal_example).ok, true);

  const tech = getTemplate('tech-decision').getSchema();
  assert.equal(tech.template, 'tech-decision');
  assert.deepEqual(tech, getTechDecisionSchema());
  assert.equal(getTemplate('tech-decision').compile(tech.minimal_example).ok, true);
  assert.equal(getTemplate('pr-review').getSchema().template, 'pr-review');
});

test('compileTemplate handles unknown names and sanitizes diagnostics', () => {
  const secret = 'unknown-template-secret';
  const unknown = compileTemplate(`missing-${secret}`, {}, { secrets: [secret] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_TEMPLATE');
  assert.ok(unknown.errors.some((e) => e.code === 'UNKNOWN_TEMPLATE'));
  assert.match(
    unknown.errors[0].hint,
    /contract-change, execution-blocked, info-request, pr-review, release-approval, resource-coordination, risk-authorization, tech-decision/,
  );
  assert.equal(JSON.stringify(unknown).includes(secret), false);

  const builtin = compileTemplate('contract-change', {}, { secrets: [secret] });
  assert.equal(builtin.ok, false);
  assert.equal(builtin.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(builtin.template, 'contract-change');
});

test('registerTemplate duplicate name conflict and invalid definitions', () => {
  for (const name of BUILTIN_TEMPLATE_NAMES) {
    assert.throws(
      () => registerTemplate({ name, compile: () => ({ ok: true }) }),
      /** @type {(error: any) => any} */ (
        (error) => {
          assert.ok(error instanceof TemplateRegistryError);
          assert.equal(error.name, 'TemplateRegistryError');
          assert.equal(error.code, 'TEMPLATE_NAME_CONFLICT');
          assert.match(error.message, /already registered/);
          return true;
        }
      ),
    );
  }

  assert.throws(() => registerTemplate({ name: 'Bad Name', compile: () => ({ ok: true }) }), TemplateRegistryError);
  assert.throws(() => registerTemplate({ name: 'no-compile' }), TemplateRegistryError);
  assert.throws(
    () => registerTemplate({ name: 'bad-validate', compile: () => {}, validate: 1 }),
    TemplateRegistryError,
  );
  assert.throws(() => registerTemplate({ name: 'bad-schema', compile: () => {}, getSchema: 1 }), TemplateRegistryError);
  assert.throws(
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array test fixture
    () => registerTemplate({ name: 'sparse', compile: () => {}, list: [1, , 3] }),
    /sparse/,
  );
  const sparse = { name: 'sparse2', compile: () => {} };
  sparse.arr = new Array(2);
  assert.throws(() => registerTemplate(sparse), /sparse/);
  assert.throws(() => registerTemplate({ name: 'forbidden', compile: () => {}, ['__proto__']: {} }), /forbidden/i);
});

test('programmatic custom template is compiled and post-sanitized fail-closed', () => {
  const custom = registerTemplate({
    name: 'registry-test-custom',
    version: '0.9',
    description: 'Custom template for registry tests',
    validate(input) {
      return { ok: true };
    },
    getSchema() {
      return {
        template: 'registry-test-custom',
        schema_version: '1.0',
        json_schema: { type: 'object' },
        minimal_example: {},
      };
    },
    compile(input, context) {
      if (input?.throwSecret) {
        throw new Error(`boom pok-secret-token ${input.throwSecret}`);
      }
      if (input?.badRequest) {
        return { ok: true, request: { kind: 'approval' } };
      }
      if (input?.badBlocks) {
        return { ok: true, blocks: [{ type: 'html', html: '<b>x</b>' }] };
      }
      if (input?.badCard) {
        return { ok: true, card: { schema: '1.0' } };
      }
      if (input?.conflict) {
        return {
          ok: true,
          request: {
            request_id: 'req_custom_1',
            protocol: 'agent_hitl_v1',
            source_bot: 'custom-bot',
            kind: 'approval',
            title: 'Legacy protocol template',
            summary: 'Custom summary',
            subject_id: 'custom:subject',
            options: [
              { id: 'a', label: 'Approve', style: 'primary' },
              { id: 'b', label: 'Reject', style: 'danger' },
            ],
          },
          blocks: [
            { type: 'summary', markdown: input.markdown ?? 'custom body' },
            {
              type: 'actions',
              request: {
                request_id: 'req_custom_1',
                source_bot: 'custom-bot',
                kind: 'approval',
                title: 'Legacy protocol template',
                summary: 'Custom summary',
                subject_id: 'custom:subject',
                options: [
                  { id: 'a', label: 'Approve', style: 'primary' },
                  { id: 'b', label: 'Reject', style: 'danger' },
                ],
              },
            },
          ],
          card: {
            schema: '2.0',
            header: { title: { tag: 'plain_text', content: 'Custom' } },
            body: { elements: [{ tag: 'markdown', content: 'custom' }] },
          },
          extra: input.extra,
        };
      }
      return { ok: true };
    },
  });

  assert.equal(custom.name, 'registry-test-custom');
  assert.ok(listTemplates().includes('registry-test-custom'));
  assert.equal(getTemplate('registry-test-custom'), custom);

  const secret = 'registry-secret-value';
  const conflicted = compileTemplate(
    'registry-test-custom',
    {
      conflict: true,
      markdown: `body token=abc ${secret}`,
      extra: { token: `Bearer ${secret}`, url: 'https://user:pass@x.test/a?token=abc' },
    },
    { secrets: [secret] },
  );
  assert.equal(conflicted.ok, true);
  assert.equal(JSON.stringify(conflicted).includes(secret), false);
  assert.equal(JSON.stringify(conflicted).includes('token=abc'), false);
  assert.equal(conflicted.extra.url.includes('user:pass'), false);

  const failRequest = compileTemplate('registry-test-custom', { badRequest: true });
  assert.equal(failRequest.ok, false);
  assert.equal(failRequest.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(failRequest.errors[0].code, 'SANITIZED_BOUNDS_ERROR');

  const failBlocks = compileTemplate('registry-test-custom', { badBlocks: true });
  assert.equal(failBlocks.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(failBlocks.errors[0].code, 'SANITIZED_BOUNDS_ERROR');

  const failCard = compileTemplate('registry-test-custom', { badCard: true });
  assert.equal(failCard.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(failCard.errors[0].code, 'SANITIZED_BOUNDS_ERROR');

  const thrown = compileTemplate('registry-test-custom', { throwSecret: secret }, { secrets: [secret] });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(JSON.stringify(thrown).includes(secret), false);

  const invalidDef = registerTemplate({
    name: 'registry-test-invalid-result',
    compile() {
      return [];
    },
  });
  const invalidResult = compileTemplate(invalidDef.name, {});
  assert.equal(invalidResult.ok, false);
  assert.equal(invalidResult.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(invalidResult.errors[0].code, 'INVALID_TEMPLATE_RESULT');
});

test('createTemplateCatalog lists descriptors, layers externals and sanitizes', () => {
  const descriptors = createTemplateCatalog().listTemplateDescriptors();
  assert.deepEqual(descriptors, [
    {
      name: 'contract-change',
      version: '1.0',
      description: contractChangeTemplate.description,
      source: 'builtin',
    },
    {
      name: 'execution-blocked',
      version: '1.0',
      description: executionBlockedTemplate.description,
      source: 'builtin',
    },
    {
      name: 'info-request',
      version: '1.0',
      description: infoRequestTemplate.description,
      source: 'builtin',
    },
    {
      name: 'pr-review',
      version: prReviewTemplate.version,
      description: prReviewTemplate.description,
      source: 'builtin',
    },
    {
      name: 'registry-test-custom',
      version: '0.9',
      description: 'Custom template for registry tests',
      source: 'custom',
    },
    {
      name: 'registry-test-invalid-result',
      version: null,
      description: '',
      source: 'custom',
    },
    {
      name: 'release-approval',
      version: '1.0',
      description: releaseApprovalTemplate.description,
      source: 'builtin',
    },
    {
      name: 'resource-coordination',
      version: '1.0',
      description: resourceCoordinationTemplate.description,
      source: 'builtin',
    },
    {
      name: 'risk-authorization',
      version: '1.0',
      description: riskAuthorizationTemplate.description,
      source: 'builtin',
    },
    {
      name: 'tech-decision',
      version: '1.0',
      description: techDecisionTemplate.description,
      source: 'builtin',
    },
  ]);
  assert.equal(createTemplateCatalog().listTemplates().includes('registry-test-custom'), true);

  const secret = 'external-secret-value';
  const externalTemplate = {
    name: 'registry-test-external',
    version: '2.0',
    description: `External token=abc ${secret}`,
    compile(input, context) {
      return {
        ok: true,
        template: 'registry-test-external',
        echo: input.echo,
        schema: { $schema: 'https://example.test/schema.json', $id: 'urn:x' },
        url: 'https://user:pass@example.test/a?token=abc#frag',
        secrets: context?.secrets,
      };
    },
    getSchema() {
      return { template: 'registry-test-external' };
    },
  };
  const catalog = createTemplateCatalog({ external: [externalTemplate] });
  const withExternal = catalog.listTemplateDescriptors({ secrets: [secret] });
  assert.deepEqual(
    withExternal.map((d) => [d.name, d.source]),
    [
      ['contract-change', 'builtin'],
      ['execution-blocked', 'builtin'],
      ['info-request', 'builtin'],
      ['pr-review', 'builtin'],
      ['registry-test-custom', 'custom'],
      ['registry-test-external', 'external'],
      ['registry-test-invalid-result', 'custom'],
      ['release-approval', 'builtin'],
      ['resource-coordination', 'builtin'],
      ['risk-authorization', 'builtin'],
      ['tech-decision', 'builtin'],
    ],
  );
  const extDescriptor = withExternal.find((d) => d.name === 'registry-test-external');
  assert.equal(extDescriptor.version, '2.0');
  assert.equal(extDescriptor.description.includes(secret), false);
  assert.equal(extDescriptor.description.includes('token=abc'), false);
  assert.deepEqual(
    createTemplateCatalog({ external: [externalTemplate] })
      .listTemplateDescriptors()
      .find((d) => d.name === 'registry-test-external').version,
    '2.0',
  );

  assert.equal(catalog.getTemplate('registry-test-external'), externalTemplate);
  assert.equal(catalog.getTemplate('missing'), null);

  const compiled = catalog.compileTemplate(
    'registry-test-external',
    {
      echo: `echo ${secret} token=abc`,
      cleanUrl: 'https://example.test/path?view=1#ok',
    },
    { secrets: [secret] },
  );
  assert.equal(compiled.ok, true);
  assert.equal(JSON.stringify(compiled).includes(secret), false);
  assert.equal(JSON.stringify(compiled).includes('token=abc'), false);
  assert.equal(compiled.schema.$schema, 'https://example.test/schema.json');
  assert.equal(compiled.url.includes('user:pass'), false);
  assert.equal(compiled.url.includes('token=abc'), false);

  const unknown = catalog.compileTemplate(`missing-${secret}`, {}, { secrets: [secret] });
  assert.equal(unknown.code, 'UNKNOWN_TEMPLATE');
  assert.match(unknown.errors[0].hint, /registry-test-external/);
  assert.equal(JSON.stringify(unknown).includes(secret), false);
});

test('createTemplateCatalog collision checks and snapshot behavior', () => {
  const externalTemplate = (name) => ({ name, compile: () => ({ ok: true }) });

  for (const name of ['contract-change', 'pr-review', 'registry-test-custom']) {
    assert.throws(
      () => createTemplateCatalog({ external: [externalTemplate(name)] }),
      /** @type {(error: any) => any} */ (
        (error) => {
          assert.ok(error instanceof TemplateRegistryError);
          assert.equal(error.code, 'TEMPLATE_NAME_CONFLICT');
          assert.equal(error.errors[0].field, 'external[0].name');
          assert.equal(error.errors[0].code, 'TEMPLATE_NAME_CONFLICT');
          return true;
        }
      ),
    );
  }

  assert.throws(
    () =>
      createTemplateCatalog({
        external: [externalTemplate('registry-test-dup'), externalTemplate('registry-test-dup')],
      }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.code, 'TEMPLATE_NAME_CONFLICT');
        assert.equal(error.errors[0].field, 'external[1].name');
        return true;
      }
    ),
  );
  assert.throws(() => createTemplateCatalog({ external: /** @type {any} */ ('not-array') }), TemplateRegistryError);
  assert.throws(() => createTemplateCatalog({ external: [{ name: 'Bad', compile: () => {} }] }), TemplateRegistryError);
  assert.throws(() => createTemplateCatalog({ external: [{ name: 'no-compile' }] }), TemplateRegistryError);
  const sparseExternal = [externalTemplate('sparse-ext')];
  delete sparseExternal[0];
  assert.throws(() => createTemplateCatalog({ external: sparseExternal }), /sparse/i);

  const snapshot = createTemplateCatalog();
  registerTemplate({
    name: 'registry-test-late',
    version: '1.0',
    compile: () => ({ ok: true }),
  });
  assert.equal(snapshot.listTemplates().includes('registry-test-late'), false);
  assert.equal(snapshot.getTemplate('registry-test-late'), null);
  assert.equal(listTemplates().includes('registry-test-late'), true);
  assert.equal(createTemplateCatalog().listTemplates().includes('registry-test-late'), true);
});

test('all compile wrappers ignore prototype-inherited context.secrets and honor own secrets', async () => {
  const secret = 'proto-inherited-secret-xyz';
  const inheritedContext = Object.create({ secrets: [secret] });
  const ownContext = { secrets: [secret] };
  const externalTemplate = {
    name: 'registry-test-secrets-parity',
    compile(input) {
      return { ok: true, echo: input.echo };
    },
  };
  const catalog = createTemplateCatalog({ external: [externalTemplate] });

  // Unknown template path across all four entry points
  const topSyncInherited = compileTemplate(`missing-${secret}`, {}, inheritedContext);
  const topAsyncInherited = await compileTemplateAsync(`missing-${secret}`, {}, inheritedContext);
  const catSyncInherited = catalog.compileTemplate(`missing-${secret}`, {}, inheritedContext);
  const catAsyncInherited = await catalog.compileTemplateAsync(`missing-${secret}`, {}, inheritedContext);

  for (const result of [topSyncInherited, topAsyncInherited, catSyncInherited, catAsyncInherited]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNKNOWN_TEMPLATE');
    assert.equal(result.template.includes(secret), true);
  }

  const topSyncOwn = compileTemplate(`missing-${secret}`, {}, ownContext);
  const topAsyncOwn = await compileTemplateAsync(`missing-${secret}`, {}, ownContext);
  const catSyncOwn = catalog.compileTemplate(`missing-${secret}`, {}, ownContext);
  const catAsyncOwn = await catalog.compileTemplateAsync(`missing-${secret}`, {}, ownContext);

  for (const result of [topSyncOwn, topAsyncOwn, catSyncOwn, catAsyncOwn]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNKNOWN_TEMPLATE');
    assert.equal(JSON.stringify(result).includes(secret), false);
  }

  // Compiled result path across catalog sync/async
  const compiledInheritedSync = catalog.compileTemplate(
    'registry-test-secrets-parity',
    { echo: `value ${secret}` },
    inheritedContext,
  );
  const compiledInheritedAsync = await catalog.compileTemplateAsync(
    'registry-test-secrets-parity',
    { echo: `value ${secret}` },
    inheritedContext,
  );
  assert.equal(compiledInheritedSync.echo.includes(secret), true);
  assert.equal(compiledInheritedAsync.echo.includes(secret), true);

  const compiledOwnSync = catalog.compileTemplate(
    'registry-test-secrets-parity',
    { echo: `value ${secret}` },
    ownContext,
  );
  const compiledOwnAsync = await catalog.compileTemplateAsync(
    'registry-test-secrets-parity',
    { echo: `value ${secret}` },
    ownContext,
  );
  assert.equal(JSON.stringify(compiledOwnSync).includes(secret), false);
  assert.equal(JSON.stringify(compiledOwnAsync).includes(secret), false);
});

test('compileTemplate and compileTemplateAsync maintain sync/async parity and compileAsync fallback', async () => {
  const syncOnlyTemplate = {
    name: 'registry-test-sync-only',
    compile(input) {
      if (input?.fail) throw new Error('sync boom');
      return { ok: true, mode: 'sync', value: input?.value ?? null };
    },
  };
  const asyncCapableTemplate = {
    name: 'registry-test-async-capable',
    compile(input) {
      return { ok: true, mode: 'sync', value: input?.value ?? null };
    },
    async compileAsync(input) {
      if (input?.fail) throw new Error('async boom');
      return { ok: true, mode: 'async', value: input?.value ?? null };
    },
  };
  registerTemplate(syncOnlyTemplate);
  registerTemplate(asyncCapableTemplate);
  const catalog = createTemplateCatalog();

  // Sync entry points must remain strictly synchronous
  const topSync = compileTemplate('registry-test-sync-only', { value: 42 });
  const catSync = catalog.compileTemplate('registry-test-sync-only', { value: 42 });
  assert.equal(topSync instanceof Promise, false);
  assert.equal(catSync instanceof Promise, false);

  // Async entry points fall back to compile() for sync-only templates
  const topAsyncPromise = compileTemplateAsync('registry-test-sync-only', { value: 42 });
  const catAsyncPromise = catalog.compileTemplateAsync('registry-test-sync-only', { value: 42 });
  assert.equal(topAsyncPromise instanceof Promise, true);
  assert.equal(catAsyncPromise instanceof Promise, true);
  assert.deepEqual(await topAsyncPromise, topSync);
  assert.deepEqual(await catAsyncPromise, catSync);

  // Unknown template parity
  assert.deepEqual(await compileTemplateAsync('missing-parity', {}), compileTemplate('missing-parity', {}));
  assert.deepEqual(
    await catalog.compileTemplateAsync('missing-parity', {}),
    catalog.compileTemplate('missing-parity', {}),
  );

  // Thrown error parity
  assert.deepEqual(
    await compileTemplateAsync('registry-test-sync-only', { fail: true }),
    compileTemplate('registry-test-sync-only', { fail: true }),
  );
  assert.deepEqual(
    await catalog.compileTemplateAsync('registry-test-sync-only', { fail: true }),
    catalog.compileTemplate('registry-test-sync-only', { fail: true }),
  );

  // Async-capable templates use compileAsync on async paths and compile on sync paths
  assert.equal(compileTemplate('registry-test-async-capable', { value: 7 }).mode, 'sync');
  assert.equal((await compileTemplateAsync('registry-test-async-capable', { value: 7 })).mode, 'async');
  assert.equal(catalog.compileTemplate('registry-test-async-capable', { value: 7 }).mode, 'sync');
  assert.equal((await catalog.compileTemplateAsync('registry-test-async-capable', { value: 7 })).mode, 'async');

  const asyncError = await catalog.compileTemplateAsync('registry-test-async-capable', { fail: true });
  assert.equal(asyncError.ok, false);
  assert.equal(asyncError.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(asyncError.errors[0].why, 'async boom');
});
