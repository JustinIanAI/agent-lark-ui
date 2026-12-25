import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BUILTIN_TEMPLATE_NAMES,
  TemplateRegistryError,
  compileTemplateAsync,
  createTemplateCatalog,
  getTemplate,
  listTemplates,
  registerTemplate,
} from '../src/templates/index.mjs';
import { INFO_REQUEST_MINIMAL_EXAMPLE } from '../src/templates/info-request.mjs';
import { PR_REVIEW_MINIMAL_EXAMPLE } from '../src/templates/pr-review.mjs';
import { buildExternalTemplate, validateExternalTemplateDefinition } from '../src/templates/external-template.mjs';
import { loadExternalTemplates } from '../src/templates/external-loader.mjs';

const tempDirs = [];
function makeTempDir(prefix = 'agent-lark-catalog-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
});

function definition(overrides = {}) {
  return {
    template_schema_version: '1.0',
    template: 'catalog-external',
    version: '1.0.0',
    description: 'Catalog external template.',
    kind: 'approval',
    title_template: 'Release {{service}} {{version}}',
    summary_template: '**{{service}} {{version}}**\n\n{{release_summary}}',
    fields: [
      {
        name: 'service',
        type: 'string',
        required: true,
        single_line: true,
        max_length: 100,
        hint: 'Service name.',
      },
      {
        name: 'version',
        type: 'string',
        required: true,
        single_line: true,
        max_length: 64,
        hint: 'Version.',
      },
      {
        name: 'release_summary',
        type: 'string',
        required: true,
        max_length: 4000,
        hint: 'Summary.',
      },
    ],
    blocks: [
      {
        type: 'summary',
        markdown: '**{{service}} {{version}}**\n\n{{release_summary}}',
      },
    ],
    minimal_example: {
      request_id: 'req_catalog_example_001',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Adds external template loading.',
    },
    ...overrides,
  };
}

function exampleInput(overrides = {}) {
  return {
    request_id: 'req_catalog_001',
    source_bot: 'release-bot',
    service: 'lark-bridge',
    version: 'v1.4.0',
    release_summary: 'Adds external template loading.',
    ...overrides,
  };
}

function writeTemplate(dir, filename, def) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, JSON.stringify(def, null, 2));
  return filePath;
}

function buildValid(raw, options) {
  const validated = validateExternalTemplateDefinition(raw, options);
  assert.equal(validated.ok, true, JSON.stringify(validated));
  return buildExternalTemplate(validated.definition, options);
}

test('catalog overlays builtin/custom/external with sorted descriptors, snapshot isolation and context delegation', () => {
  const customName = 'catalog-custom-one';
  let capturedContext;
  registerTemplate({
    name: customName,
    version: '0.5',
    description: 'Catalog custom description.',
    compile(input, context) {
      capturedContext = context;
      return {
        ok: true,
        template: customName,
        echo: input.echo,
        schema: { $schema: 'https://example.test/catalog-schema.json' },
      };
    },
  });

  const externalA = buildValid(definition({ template: 'catalog-external-a' }));
  const externalB = buildValid(definition({ template: 'catalog-external-b' }));
  const catalogA = createTemplateCatalog({ external: [externalA] });
  const catalogB = createTemplateCatalog({ external: [externalB] });

  assert.equal(Object.isFrozen(catalogA), true);
  const namesA = catalogA.listTemplates();
  assert.deepEqual(namesA, [
    'catalog-custom-one',
    'catalog-external-a',
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
  namesA.push('mutated');
  assert.deepEqual(catalogA.listTemplates(), [
    'catalog-custom-one',
    'catalog-external-a',
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
  assert.deepEqual(catalogB.listTemplates(), [
    'catalog-custom-one',
    'catalog-external-b',
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
  assert.equal(catalogA.getTemplate('catalog-external-b'), null);
  assert.equal(catalogB.getTemplate('catalog-external-a'), null);
  assert.equal(catalogA.getTemplate('catalog-external-a'), externalA);
  assert.equal(catalogA.getTemplate('pr-review'), getTemplate('pr-review'));

  const descriptors = catalogA.listTemplateDescriptors();
  assert.deepEqual(
    descriptors.map((entry) => [entry.name, entry.source]),
    [
      ['catalog-custom-one', 'custom'],
      ['catalog-external-a', 'external'],
      ['contract-change', 'builtin'],
      ['execution-blocked', 'builtin'],
      ['info-request', 'builtin'],
      ['pr-review', 'builtin'],
      ['release-approval', 'builtin'],
      ['resource-coordination', 'builtin'],
      ['risk-authorization', 'builtin'],
      ['tech-decision', 'builtin'],
    ],
  );
  descriptors[0].name = 'mutated';
  descriptors[0].description = 'mutated';
  assert.equal(catalogA.listTemplateDescriptors()[0].name, 'catalog-custom-one');
  assert.equal(catalogA.listTemplateDescriptors()[0].description, 'Catalog custom description.');

  const context = { secrets: ['catalog-secret-ctx'] };
  const compiled = catalogA.compileTemplate(customName, { echo: 'echo catalog-secret-ctx' }, context);
  assert.equal(capturedContext, context);
  assert.equal(compiled.ok, true);
  assert.equal(JSON.stringify(compiled).includes('catalog-secret-ctx'), false);
  assert.equal(compiled.schema.$schema, 'https://example.test/catalog-schema.json');

  const externalCompiled = catalogA.compileTemplate(
    'catalog-external-a',
    exampleInput({ release_summary: 'Summary catalog-secret-ctx' }),
    context,
  );
  assert.equal(externalCompiled.ok, true, JSON.stringify(externalCompiled));
  assert.equal(JSON.stringify(externalCompiled).includes('catalog-secret-ctx'), false);

  registerTemplate({
    name: 'catalog-late-custom',
    version: '1.0',
    compile: () => ({ ok: true }),
  });
  assert.equal(catalogA.listTemplates().includes('catalog-late-custom'), false);
  assert.equal(catalogA.getTemplate('catalog-late-custom'), null);
  assert.equal(listTemplates().includes('catalog-late-custom'), true);
  assert.equal(createTemplateCatalog().listTemplates().includes('catalog-late-custom'), true);
  assert.equal(listTemplates().includes('catalog-external-a'), false);
  assert.equal(getTemplate('catalog-external-a'), null);
});

test('catalog direct collisions fail closed and leave the global registry usable', () => {
  const external = (name) => ({ name, compile: () => ({ ok: true }) });
  for (const name of BUILTIN_TEMPLATE_NAMES) {
    assert.throws(
      () => createTemplateCatalog({ external: [external(name)] }),
      /** @type {(error: any) => any} */ (
        (error) => {
          assert.ok(error instanceof TemplateRegistryError);
          assert.equal(error.code, 'TEMPLATE_NAME_CONFLICT');
          assert.ok(Array.isArray(error.errors) && error.errors.length > 0);
          assert.equal(error.errors[0].code, 'TEMPLATE_NAME_CONFLICT');
          assert.equal(error.errors[0].field, 'external[0].name');
          return true;
        }
      ),
      name,
    );
  }
  const customName = 'catalog-collision-custom';
  registerTemplate({
    name: customName,
    compile: () => ({ ok: true }),
  });
  assert.throws(
    () => createTemplateCatalog({ external: [external(customName)] }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.ok(error instanceof TemplateRegistryError);
        assert.equal(error.code, 'TEMPLATE_NAME_CONFLICT');
        return true;
      }
    ),
  );
  assert.throws(
    () =>
      createTemplateCatalog({
        external: [external('catalog-dup'), external('catalog-dup')],
      }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.code, 'TEMPLATE_NAME_CONFLICT');
        assert.equal(error.errors[0].field, 'external[1].name');
        return true;
      }
    ),
  );
  for (const name of BUILTIN_TEMPLATE_NAMES) {
    assert.ok(getTemplate(name));
  }
  const usable = createTemplateCatalog();
  const builtinNames = usable.listTemplates();
  for (const name of BUILTIN_TEMPLATE_NAMES) {
    assert.equal(builtinNames.includes(name), true);
  }
});

test('loader collision policy covers builtin, registered custom and duplicate external names atomically', (t) => {
  const dir = makeTempDir();

  const builtinFile = writeTemplate(dir, 'builtin-collision.json', definition({ template: 'pr-review' }));
  let result = loadExternalTemplates({ file: builtinFile });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_NAME_CONFLICT');
  assert.equal(result.templates, undefined);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].code, 'TEMPLATE_NAME_CONFLICT');
  assert.equal(result.errors[0].source, 'file');
  assert.equal(result.errors[0].basename, 'builtin-collision.json');

  const customName = 'catalog-collision-loader-custom';
  registerTemplate({
    name: customName,
    compile: () => ({ ok: true }),
  });
  const customFile = writeTemplate(dir, 'custom-collision.json', definition({ template: customName }));
  result = loadExternalTemplates({ file: customFile });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_NAME_CONFLICT');
  assert.equal(result.templates, undefined);

  const dupDir = path.join(dir, 'dup');
  fs.mkdirSync(dupDir);
  writeTemplate(dupDir, 'b.json', definition({ template: 'catalog-dup-template' }));
  writeTemplate(dupDir, 'a.json', definition({ template: 'catalog-dup-template' }));
  result = loadExternalTemplates({ dir: dupDir });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_NAME_CONFLICT');
  assert.equal(result.errors[0].basename, 'b.json');
  assert.equal(result.errors[0].source, 'dir');

  const validFile = writeTemplate(path.join(dir), 'valid.json', definition({ template: 'catalog-valid-atomic' }));
  const mixedDir = path.join(dir, 'mixed');
  fs.mkdirSync(mixedDir);
  writeTemplate(mixedDir, 'z-builtin.json', definition({ template: 'tech-decision' }));
  result = loadExternalTemplates({ file: validFile, dir: mixedDir });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_NAME_CONFLICT');
  assert.equal(result.templates, undefined);
  const okLoad = loadExternalTemplates({ file: validFile });
  assert.equal(okLoad.ok, true);
  assert.deepEqual(
    okLoad.templates.map((template) => template.name),
    ['catalog-valid-atomic'],
  );
  assert.equal(Object.isFrozen(okLoad.templates), true);
});

test('repeated loads are deterministic and catalog descriptors/results sanitize secrets and controls', () => {
  const dir = makeTempDir();
  const secret = 'catalog-active-secret-789';
  const control = '\u0001\u0085';
  const externalName = 'catalog-deterministic';
  writeTemplate(
    dir,
    'z.json',
    definition({
      template: externalName,
      description: `Description ${secret} token=abc${control}`,
    }),
  );
  writeTemplate(dir, 'a.json', definition({ template: 'catalog-alpha-det' }));

  const first = loadExternalTemplates({ dir, secrets: [secret] });
  const second = loadExternalTemplates({ dir, secrets: [secret] });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const firstDescriptors = createTemplateCatalog({ external: first.templates }).listTemplateDescriptors({
    secrets: [secret],
  });
  const secondDescriptors = createTemplateCatalog({ external: second.templates }).listTemplateDescriptors({
    secrets: [secret],
  });
  assert.deepEqual(firstDescriptors, secondDescriptors);
  assert.deepEqual(
    firstDescriptors.filter((entry) => entry.source !== 'custom').map((entry) => entry.name),
    [
      'catalog-alpha-det',
      'catalog-deterministic',
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  );
  const extDescriptor = firstDescriptors.find((entry) => entry.name === externalName);
  assert.equal(extDescriptor.source, 'external');
  assert.equal(extDescriptor.description.includes(secret), false);
  assert.equal(extDescriptor.description.includes('token=abc'), false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(JSON.stringify(firstDescriptors)), false);

  const catalog = createTemplateCatalog({ external: first.templates });
  const compiled = catalog.compileTemplate(
    externalName,
    exampleInput({
      release_summary: `Body ${secret} token=abc${control}`,
      service: `svc-${secret}`,
    }),
    { secrets: [secret] },
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  const serialized = JSON.stringify(compiled);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('token=abc'), false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(serialized), false);

  const unknown = catalog.compileTemplate(`ghost-${secret}${control}`, {}, { secrets: [secret] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_TEMPLATE');
  assert.equal(JSON.stringify(unknown).includes(secret), false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(JSON.stringify(unknown)), false);
});

test('compileTemplateAsync runs async ComposerAdapter for pr-review and info-request and falls back to sync compile() for sync-only templates', async () => {
  const catalog = createTemplateCatalog();

  // Both pr-review and info-request expose compileAsync on their registered template objects
  assert.equal(typeof catalog.getTemplate('pr-review').compileAsync, 'function');
  assert.equal(typeof catalog.getTemplate('info-request').compileAsync, 'function');

  // Sync compileTemplate remains strictly synchronous (never returns a Promise/thenable)
  const syncResult = catalog.compileTemplate('info-request', INFO_REQUEST_MINIMAL_EXAMPLE);
  assert.equal(typeof syncResult?.then, 'undefined');
  assert.equal(syncResult.ok, true);

  // Async adapter for pr-review (receives blocks[] via unified composeBlockSurface)
  let prAdapterCalled = false;
  const prAdapter = {
    name: 'catalog-async-pr-adapter',
    async compose(blocks) {
      prAdapterCalled = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const actionsBlock = blocks.find((b) => b.type === 'actions');
      return [{ type: 'summary', markdown: 'Async PR adapter summary' }, actionsBlock];
    },
  };
  const prAsync = await catalog.compileTemplateAsync('pr-review', PR_REVIEW_MINIMAL_EXAMPLE, { adapter: prAdapter });
  assert.equal(prAdapterCalled, true);
  assert.equal(prAsync.ok, true, JSON.stringify(prAsync));
  assert.equal(prAsync.blocks[0].markdown, 'Async PR adapter summary');
  assert.equal(prAsync.warnings, undefined);

  // Async adapter for info-request (receives blocks[] via composeBlockSurface)
  let infoAdapterCalled = false;
  const infoAdapter = {
    name: 'catalog-async-info-adapter',
    async compose(blocks) {
      infoAdapterCalled = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const actionsBlock = blocks.find((b) => b.type === 'actions');
      return [{ type: 'summary', markdown: 'Async info-request adapter summary' }, actionsBlock];
    },
  };
  const infoAsync = await catalog.compileTemplateAsync('info-request', INFO_REQUEST_MINIMAL_EXAMPLE, {
    adapter: infoAdapter,
  });
  assert.equal(infoAdapterCalled, true);
  assert.equal(infoAsync.ok, true, JSON.stringify(infoAsync));
  assert.equal(infoAsync.blocks[0].markdown, 'Async info-request adapter summary');
  assert.equal(infoAsync.warnings, undefined);

  // Sync-only custom template falls back cleanly to compile() and runs finalizeCompileResult
  const syncCustomName = 'catalog-sync-only-async-fallback';
  const secret = 'SUPER_SECRET_SYNC_FALLBACK_TOKEN';
  registerTemplate({
    name: syncCustomName,
    version: '1.0',
    compile(input) {
      return {
        ok: true,
        template: syncCustomName,
        note: `echo ${input.note}`,
      };
    },
  });
  const catalogWithSyncCustom = createTemplateCatalog();
  const fallbackResult = await catalogWithSyncCustom.compileTemplateAsync(
    syncCustomName,
    { note: `leak-${secret}` },
    { secrets: [secret] },
  );
  assert.equal(fallbackResult.ok, true);
  assert.equal(JSON.stringify(fallbackResult).includes(secret), false);

  // Module-level compileTemplateAsync works identically
  const modResult = await compileTemplateAsync('info-request', INFO_REQUEST_MINIMAL_EXAMPLE, { adapter: infoAdapter });
  assert.equal(modResult.ok, true);
  assert.equal(modResult.blocks[0].markdown, 'Async info-request adapter summary');

  // Non-function compileAsync fails closed in registerTemplate and createTemplateCatalog
  assert.throws(
    () =>
      registerTemplate({
        name: 'bad-compile-async-reg',
        compile: () => ({ ok: true }),
        compileAsync: 'not-a-function',
      }),
    TemplateRegistryError,
  );
  assert.throws(
    () =>
      createTemplateCatalog({
        external: [
          {
            name: 'bad-compile-async-ext',
            compile: () => ({ ok: true }),
            compileAsync: 42,
          },
        ],
      }),
    TemplateRegistryError,
  );
});
