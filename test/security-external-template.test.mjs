import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validateExternalTemplateDefinition, buildExternalTemplate } from '../src/templates/external-template.mjs';
import { loadExternalTemplates } from '../src/templates/external-loader.mjs';
import * as rootApi from '../src/index.mjs';
import { createMcpServer, ExternalTemplateLoadError } from '../src/mcp-server.mjs';

function baseDefinition() {
  return {
    template_schema_version: '1.0',
    template: 'security-check',
    version: '1.0',
    description: 'Security test template.',
    kind: 'approval',
    title_template: 'Title {{title_value}}',
    summary_template: '{{body}}',
    fields: [
      {
        name: 'title_value',
        type: 'string',
        required: true,
        max_length: 200,
        single_line: true,
      },
      {
        name: 'body',
        type: 'string',
        required: true,
        max_length: 4000,
      },
      {
        name: 'url',
        type: 'string',
        required: false,
        max_length: 2000,
        single_line: true,
      },
    ],
    blocks: [{ type: 'summary', markdown: '{{body}}' }],
    minimal_example: {
      request_id: 'req_security_001',
      source_bot: 'security-bot',
      title_value: 'Title value',
      body: 'Body value',
    },
  };
}

function build(raw) {
  const validated = validateExternalTemplateDefinition(raw);
  assert.equal(validated.ok, true, JSON.stringify(validated));
  return buildExternalTemplate(validated.definition);
}

test('source audit: external modules contain no dynamic code execution or regexp construction', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'templates');
  for (const file of [
    'strict-json.mjs',
    'external-template.mjs',
    'external-declaration-validator.mjs',
    'external-declaration-blocks.mjs',
    'external-interpolation.mjs',
    'external-loader.mjs',
    'sanitize.mjs',
    'pr-review.mjs',
    'contract-change.mjs',
    'tech-decision.mjs',
    'index.mjs',
  ]) {
    const source = readFileSync(path.join(root, file), 'utf8');
    assert.equal(/\beval\b/.test(source), false, `${file}: eval`);
    assert.equal(/new\s+Function\b/.test(source), false, `${file}: new Function`);
    assert.equal(/\bFunction\s*\(/.test(source), false, `${file}: Function()`);
    assert.equal(/\bvm\b/.test(source), false, `${file}: vm`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${file}: require`);
    assert.equal(/\bimport\s*\(/.test(source), false, `${file}: dynamic import`);
    assert.equal(/\bRegExp\b/.test(source), false, `${file}: RegExp`);
    assert.equal(/\bchild_process\b/.test(source), false, `${file}: child_process`);
  }
});

test('placeholder scanner stays linear under malformed amplification payloads', () => {
  const hostile = [
    '{{'.repeat(5000),
    '}}'.repeat(5000),
    '{{title_value'.repeat(3000),
    '{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{'.repeat(200),
    'x{{'.repeat(6000),
    `${'{{title_value}}'.repeat(1000)}`,
  ];
  const start = Date.now();
  for (const templateString of hostile) {
    const candidate = baseDefinition();
    candidate.title_template = templateString;
    const result = validateExternalTemplateDefinition(candidate);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_EXTERNAL_TEMPLATE');
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
    for (const entry of result.errors) {
      assert.equal(typeof entry.field, 'string');
      assert.equal(typeof entry.code, 'string');
    }
  }
  assert.ok(Date.now() - start < 2000);
});

test('values containing placeholders are never re-expanded and static structures reject raw blocks/options', () => {
  const template = build(baseDefinition());
  const literalPayload = "{{body}} {{title_value}} $& $1 $` $' \\";
  const result = template.compile({
    request_id: 'req_security_002',
    source_bot: 'security-bot',
    title_value: literalPayload,
    body: 'Literal body {{title_value}}',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.request.title, `Title ${literalPayload}`);
  assert.equal(result.request.summary, 'Literal body {{title_value}}');
  assert.equal(result.blocks[0].markdown, 'Literal body {{title_value}}');

  const rawBlock = baseDefinition();
  rawBlock.blocks = [
    {
      type: 'summary',
      markdown: 'ok',
      card: { schema: '2.0' },
      html: '<script>alert(1)</script>',
    },
  ];
  const rawBlockResult = validateExternalTemplateDefinition(rawBlock);
  assert.equal(rawBlockResult.ok, false);
  assert.equal(
    rawBlockResult.errors.some((e) => e.code === 'UNKNOWN_FIELD'),
    true,
  );
  assert.equal(JSON.stringify(rawBlockResult).includes('<script>'), false);

  const rawActions = baseDefinition();
  rawActions.options = [
    { id: 'a', label: 'A', payload: { action: 'evil' } },
    { id: 'b', label: 'B' },
  ];
  const rawActionsResult = validateExternalTemplateDefinition(rawActions);
  assert.equal(rawActionsResult.ok, false);
  assert.equal(
    rawActionsResult.errors.some((e) => e.code === 'INVALID_OPTION'),
    true,
  );
});

test('minimal_example and schema URL domains sanitize sensitive values while preserving clean URLs', () => {
  const secret = 'sk-live/URLSAMPLE_SECRET';
  const raw = baseDefinition();
  raw.minimal_example.url = 'https://example.com/release#section';
  raw.minimal_example.notes = 'token=literal-secret';
  raw.fields.push({
    name: 'notes',
    type: 'string',
    required: false,
    max_length: 200,
    single_line: true,
  });
  raw.description = 'https://user:pass@example.com/path?token=abc#frag and https://example.com/clean#ok';
  const validated = validateExternalTemplateDefinition(raw, { secrets: [secret] });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  assert.equal(validated.definition.minimal_example.url, 'https://example.com/release#section');
  assert.equal(validated.definition.minimal_example.notes, '[REDACTED]');
  assert.equal(JSON.stringify(validated.definition).includes('literal-secret'), false);
  assert.equal(validated.definition.description.includes('user:pass'), false);
  assert.equal(validated.definition.description.includes('token=abc'), false);
  assert.equal(validated.definition.description.includes('https://example.com/clean#ok'), true);

  const template = buildExternalTemplate(validated.definition, { secrets: [secret] });
  const schema = template.getSchema({ secrets: [secret] });
  assert.equal(schema.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(JSON.stringify(schema).includes('https://json-schema.org/draft/2020-12/schema'), true);
  assert.equal(schema.minimal_example.url, 'https://example.com/release#section');
  assert.equal(schema.minimal_example.notes, '[REDACTED]');
  assert.equal(template.compile(schema.minimal_example).ok, true);

  const sensitiveUrlRaw = baseDefinition();
  sensitiveUrlRaw.minimal_example.url = 'https://user:pass@example.com/path?token=abc&x=1#access_token=abc';
  const validatedSensitive = validateExternalTemplateDefinition(sensitiveUrlRaw, {
    secrets: [],
  });
  assert.equal(validatedSensitive.ok, true);
  const storedUrl = validatedSensitive.definition.minimal_example.url;
  assert.equal(storedUrl.includes('user:pass'), false);
  assert.equal(storedUrl.includes('token='), false);
  assert.equal(storedUrl.includes('access_token'), false);
  const schemaSensitive = buildExternalTemplate(validatedSensitive.definition).getSchema();
  assert.equal(schemaSensitive.minimal_example.url.includes('user:pass'), false);

  const nonHttpRaw = baseDefinition();
  nonHttpRaw.minimal_example.url = 'token=literal-secret';
  const validatedNonHttp = validateExternalTemplateDefinition(nonHttpRaw, {
    secrets: [],
  });
  assert.equal(validatedNonHttp.ok, true);
  assert.equal(validatedNonHttp.definition.minimal_example.url, '[REDACTED]');
});

test('input getters and proxies fail closed without invocation leaks or raw throws', () => {
  const template = build(baseDefinition());
  let getterInvoked = false;
  const input = {
    request_id: 'req_security_003',
    source_bot: 'security-bot',
    title_value: 'Title',
    body: 'Body',
  };
  Object.defineProperty(input, 'url', {
    enumerable: true,
    configurable: true,
    get() {
      getterInvoked = true;
      throw new Error('GETTER_SECRET_MESSAGE');
    },
  });
  /** @type {any} */
  let result;
  assert.doesNotThrow(() => {
    result = template.compile(input);
  });
  assert.equal(getterInvoked, false);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(JSON.stringify(result).includes('GETTER_SECRET_MESSAGE'), false);

  const throwingProxy = new Proxy(
    {
      request_id: 'req_security_004',
      source_bot: 'security-bot',
      title_value: 'Title',
      body: 'Body',
    },
    {
      ownKeys() {
        throw new Error('PROXY_SECRET_MESSAGE');
      },
    },
  );
  assert.doesNotThrow(() => {
    result = template.compile(throwingProxy);
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(JSON.stringify(result).includes('PROXY_SECRET_MESSAGE'), false);
});

test('prototype pollution attempts through definition, example and input stay isolated', () => {
  const raw = baseDefinition();
  Object.defineProperty(raw.minimal_example, 'constructor', {
    value: { prototype: { polluted: 'yes' } },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const result = validateExternalTemplateDefinition(raw);
  assert.equal(result.ok, false);
  assert.equal(result.error, undefined);
  assert.equal(
    result.errors.some((e) => e.code === 'FORBIDDEN_KEY'),
    true,
  );
  assert.equal(/** @type {any} */ ({}).polluted, undefined);

  const template = build(baseDefinition());
  const input = {
    request_id: 'req_security_005',
    source_bot: 'security-bot',
    title_value: 'Title',
    body: 'Body',
  };
  Object.defineProperty(input, 'prototype', {
    value: { polluted: 'yes' },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const compiled = template.compile(input);
  assert.equal(compiled.ok, false);
  assert.equal(
    compiled.errors.some((e) => e.code === 'FORBIDDEN_KEY'),
    true,
  );
  assert.equal(/** @type {any} */ ({}).polluted, undefined);
  assert.equal(/** @type {any} */ (Object.prototype).polluted, undefined);
});

test('fuzz malformed declarations and inputs return structured envelopes without throwing', () => {
  const mutations = [
    (raw) => {
      raw.template_schema_version = null;
    },
    (raw) => {
      raw.fields = null;
    },
    (raw) => {
      raw.fields = [{ name: 'x', type: 'string', max_length: -1 }];
    },
    (raw) => {
      raw.fields = [{ name: 'x', type: 'string_list', single_line: true }];
    },
    (raw) => {
      raw.subject = [];
    },
    (raw) => {
      raw.subject = { id_template: 42 };
    },
    (raw) => {
      raw.blocks = [null];
    },
    (raw) => {
      raw.blocks = [{ type: 'callout', markdown: '{{}}' }];
    },
    (raw) => {
      raw.blocks = [{ type: 'image', img_key: 'img_@@' }];
    },
    (raw) => {
      raw.options = 'not-array';
    },
    (raw) => {
      raw.minimal_example = [];
    },
    (raw) => {
      raw.title_template = '\u0000\u0001';
    },
    (raw) => {
      raw.description = 'bad\u007fcontrol';
    },
    (raw) => {
      raw.fields[0].name = 'a'.repeat(500);
    },
    (raw) => {
      raw.fields[0].max_length = Number.MAX_SAFE_INTEGER;
    },
    (raw) => {
      raw.blocks[0].markdown = 'x'.repeat(25000);
    },
  ];
  for (const mutate of mutations) {
    const raw = baseDefinition();
    mutate(raw);
    /** @type {any} */
    let result;
    assert.doesNotThrow(() => {
      result = validateExternalTemplateDefinition(raw);
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'INVALID_EXTERNAL_TEMPLATE');
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
    for (const entry of result.errors) {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(entry.why), false);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(entry.hint), false);
      assert.ok(entry.why.length <= 300);
      assert.ok(entry.hint.length <= 300);
    }
  }

  const template = build(baseDefinition());
  const weirdInputs = [
    {},
    [],
    'string',
    42,
    null,
    { request_id: 'r', source_bot: 'b', title_value: {}, body: [] },
    { request_id: 'r', source_bot: 'b', title_value: 't', body: 'b', url: { nested: { deep: true } } },
    { request_id: 'r', source_bot: 'b', title_value: 't', body: 'b', url: 'x'.repeat(3000) },
    { request_id: 'r', source_bot: 'b', title_value: 't', body: 'b', ['x'.repeat(5000)]: 'v' },
  ];
  for (const input of weirdInputs) {
    /** @type {any} */
    let result;
    assert.doesNotThrow(() => {
      result = template.compile(input);
    });
    assert.equal(result.ok, false, JSON.stringify(result).slice(0, 400));
    assert.equal(
      ['MISSING_REQUIRED_EVIDENCE', 'INVALID_TEMPLATE_INPUT', 'TEMPLATE_COMPILE_ERROR'].includes(result.code),
      true,
    );
    assert.equal(result.template, 'security-check');
  }
});

test('S2-T7 public API exports locked Slice 1/2 names and preserves existing exports', () => {
  const rootExports = /** @type {Record<string, any>} */ ({ ...rootApi });
  for (const name of [
    'CONTRACT_CHANGE_TEMPLATE',
    'CONTRACT_CHANGE_SCHEMA_VERSION',
    'DEFAULT_CONTRACT_CHANGE_OPTIONS',
    'CONTRACT_CHANGE_JSON_SCHEMA',
    'CONTRACT_CHANGE_MINIMAL_EXAMPLE',
    'contractChangeTemplate',
    'validateContractChangeInput',
    'assertValidContractChangeInput',
    'compileContractChangeInput',
    'getContractChangeSchema',
    'TECH_DECISION_TEMPLATE',
    'TECH_DECISION_SCHEMA_VERSION',
    'DEFAULT_TECH_DECISION_OPTIONS',
    'TECH_DECISION_JSON_SCHEMA',
    'TECH_DECISION_MINIMAL_EXAMPLE',
    'techDecisionTemplate',
    'validateTechDecisionInput',
    'assertValidTechDecisionInput',
    'compileTechDecisionInput',
    'getTechDecisionSchema',
    'BUILTIN_TEMPLATE_NAMES',
    'createTemplateCatalog',
  ]) {
    assert.notEqual(rootExports[name], undefined, `missing Slice 1 export ${name}`);
  }
  for (const numberName of ['CONTRACT_CHANGE_TEMPLATE', 'TECH_DECISION_TEMPLATE']) {
    assert.equal(typeof rootExports[numberName], 'string');
  }
  for (const fnName of [
    'contractChangeTemplate',
    'validateContractChangeInput',
    'assertValidContractChangeInput',
    'compileContractChangeInput',
    'getContractChangeSchema',
    'techDecisionTemplate',
    'validateTechDecisionInput',
    'assertValidTechDecisionInput',
    'compileTechDecisionInput',
    'getTechDecisionSchema',
  ]) {
    if (fnName.endsWith('Template')) {
      assert.equal(typeof rootExports[fnName], 'object', fnName);
    } else {
      assert.equal(typeof rootExports[fnName], 'function', fnName);
    }
  }
  for (const fnName of [
    'loadExternalTemplates',
    'validateExternalTemplateDefinition',
    'buildExternalTemplate',
    'parseStrictJson',
  ]) {
    assert.equal(typeof rootExports[fnName], 'function', fnName);
  }
  assert.equal(rootApi.AGENT_LARK_TEMPLATES_ENV, 'AGENT_LARK_TEMPLATES_DIR');
  assert.equal(rootApi.MAX_TEMPLATE_FILE_BYTES, 262144);
  assert.equal(rootApi.MAX_TEMPLATE_JSON_DEPTH, 32);
  assert.equal(rootApi.MAX_TEMPLATE_DIR_ENTRIES, 1024);
  assert.equal(rootApi.MAX_TEMPLATE_FILES, 64);
  assert.equal(rootApi.MAX_EXTERNAL_FIELDS, 32);
  assert.equal(rootApi.MAX_EXTERNAL_BLOCKS, 32);
  assert.equal(rootApi.MAX_EXTERNAL_LIST_ITEMS, 20);
  assert.equal(rootApi.MAX_EXTERNAL_TEMPLATE_STRING_CHARS, 20000);
  assert.equal(rootApi.MAX_EXTERNAL_PLACEHOLDERS_PER_STRING, 64);
  assert.equal(rootApi.MAX_EXTERNAL_INPUT_CHARS, 262144);
  assert.equal(rootApi.MAX_EXTERNAL_RENDERED_CHARS, 262144);
  assert.equal(rootApi.MAX_DIAGNOSTIC_CHARS, 300);
  assert.equal(rootApi.EXTERNAL_TEMPLATE_SCHEMA_VERSION, '1.0');
  assert.deepEqual(rootApi.FORBIDDEN_KEYS, ['__proto__', 'constructor', 'prototype']);
  assert.ok(Array.isArray(rootApi.RESERVED_FIELD_NAMES));
  assert.equal(rootApi.RESERVED_FIELD_NAMES.includes('request_id'), true);
  assert.equal(typeof rootApi.ExternalTemplateLoadError, 'function');
  assert.equal(rootApi.ExternalTemplateLoadError, ExternalTemplateLoadError);
  assert.equal(rootApi.ExternalTemplateLoadError.prototype instanceof Error, true);
  for (const existing of [
    'validateDecisionRequest',
    'renderDecisionCard',
    'validateBlocks',
    'registerTemplate',
    'getTemplate',
    'listTemplates',
    'compileTemplate',
    'prReviewTemplate',
    'TemplateValidationError',
    'createMcpServer',
    'runMcpStdio',
    'MCP_TOOLS',
  ]) {
    assert.notEqual(rootExports[existing], undefined, `existing export missing: ${existing}`);
  }
  assert.equal(new Set(Object.keys(rootApi)).size, Object.keys(rootApi).length);
});

test('S2-T7 source audit: loader security contract, no forbidden imports, package filter excludes specs', () => {
  const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const loader = readFileSync(path.join(rootDir, 'src', 'templates', 'external-loader.mjs'), 'utf8');
  for (const token of [
    'realpathSync',
    'lstatSync',
    'openSync',
    'fstatSync',
    'readSync',
    'closeSync',
    'O_RDONLY',
    'O_NOFOLLOW',
    'O_NONBLOCK',
    'residual risk',
    'macOS',
    'Linux',
    'openat',
  ]) {
    assert.equal(loader.includes(token), true, `loader missing ${token}`);
  }
  for (const forbidden of [
    'readFileSync',
    'readFile(',
    '/proc/self/fd',
    'O_CLOEXEC',
    'O_DIRECTORY',
    'process.platform',
  ]) {
    assert.equal(loader.includes(forbidden), false, `loader contains forbidden ${forbidden}`);
  }
  assert.equal(/\beval\b/.test(loader), false);
  assert.equal(/\bRegExp\b/.test(loader), false);
  assert.equal(/\bimport\s*\(/.test(loader), false);
  assert.equal(/\brequire\s*\(/.test(loader), false);

  const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.2.0');
  assert.equal(Array.isArray(pkg.files), true);
  assert.equal(
    pkg.files.some((entry) => typeof entry === 'string' && entry.startsWith('specs')),
    false,
  );
  assert.deepEqual(pkg.dependencies, { '@larksuiteoapi/node-sdk': '^1.46.0' });
  assert.deepEqual(pkg.devDependencies, {
    '@biomejs/biome': '2.6.12',
    '@types/node': '22.20.8',
    typescript: '5.9.3',
  });
  const lock = JSON.parse(readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, '1.2.0');
  assert.equal(lock.packages?.['']?.version, '1.2.0');
  assert.equal(rootApi.MCP_SERVER_VERSION, '1.2.0');
  const mcpBin = readFileSync(path.join(rootDir, 'bin', 'agent-lark-mcp.mjs'), 'utf8');
  assert.match(mcpBin, /process\.exitCode = await runMcpStdio\(\);/);
  assert.equal(mcpBin.includes('templateFile'), false);
  assert.equal(mcpBin.includes('templatesDir'), false);
});

test('S2-T7 docs and Skill sync cover Slice 2 external format, flags, env, security and errors', () => {
  const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const readme = readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  const protocol = readFileSync(path.join(rootDir, 'docs', 'protocol.md'), 'utf8');
  const changelog = readFileSync(path.join(rootDir, 'CHANGELOG.md'), 'utf8');
  const skill = readFileSync(path.join(rootDir, 'skills', 'agent-lark-ui', 'SKILL.md'), 'utf8');
  const skillLines = skill.trimEnd().split(/\r?\n/).length;
  assert.ok(skillLines >= 35 && skillLines <= 50, `SKILL.md lines=${skillLines}`);
  for (const token of [
    '--template-file',
    '--templates-dir',
    'AGENT_LARK_TEMPLATES_DIR',
    'TEMPLATE_NAME_CONFLICT',
    'declarative JSON v1',
    'allow_input: false',
    'MISSING_REQUIRED_EVIDENCE',
  ]) {
    assert.equal(skill.includes(token), true, `SKILL missing ${token}`);
  }
  assert.equal(readme.includes('NUL/C0/C1'), false, 'README must not overstate C1 control rejection');
  assert.equal(readme.includes('NUL/C0/DEL'), true, 'README must state actual NUL/C0/DEL control scope');
  for (const token of [
    'contract-change',
    'tech-decision',
    '--list-templates',
    '--template-file',
    '--templates-dir',
    'AGENT_LARK_TEMPLATES_DIR',
    'template_schema_version',
    'minimal_example',
    'TEMPLATE_NAME_CONFLICT',
    'TEMPLATE_PATH_UNSAFE',
    'INVALID_EXTERNAL_TEMPLATE',
    'O_NOFOLLOW',
    'O_NONBLOCK',
    'realpathSync',
    'fstatSync',
    '262144',
    'ExternalTemplateLoadError',
    'allow_input: false',
    'MISSING_REQUIRED_EVIDENCE',
    'scrub',
  ]) {
    assert.equal(readme.includes(token), true, `README missing ${token}`);
  }
  for (const token of [
    'External declarative JSON v1 templates',
    'DecisionRequest',
    'blocks',
    'Card 2.0',
    '--template-file',
    '--templates-dir',
    'AGENT_LARK_TEMPLATES_DIR',
    'parseStrictJson',
    'TEMPLATE_NAME_CONFLICT',
    'TEMPLATE_PATH_UNSAFE',
    'INVALID_EXTERNAL_TEMPLATE',
    'ExternalTemplateLoadError',
    'O_NOFOLLOW',
    'O_NONBLOCK',
    'allow_input: false',
    'MISSING_REQUIRED_EVIDENCE',
    'runMcpStdio',
  ]) {
    assert.equal(protocol.includes(token), true, `protocol missing ${token}`);
  }
  const releaseSection = changelog.slice(changelog.indexOf('## v0.7.0'), changelog.indexOf('## v0.6.1'));
  for (const token of [
    'Slice 2',
    'loadExternalTemplates',
    'parseStrictJson',
    'TEMPLATE_NAME_CONFLICT',
    'ExternalTemplateLoadError',
    'AGENT_LARK_TEMPLATES_DIR',
    'O_NOFOLLOW',
  ]) {
    assert.equal(releaseSection.includes(token), true, `CHANGELOG v0.7.0 missing ${token}`);
  }
});

test('S2-T7 cross-surface prototype pollution attempt fails closed at loader, CLI and MCP without polluting prototypes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-sec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const badFile = path.join(dir, 'pollute.json');
  const secret = 'pollution-secret-123';
  fs.writeFileSync(
    badFile,
    `{"template_schema_version":"1.0","template":"pollute","version":"1.0","description":"x","minimal_example":{"__proto__":{"polluted":"${secret}"}}}`,
  );

  const loaded = loadExternalTemplates({ file: badFile, secrets: [secret] });
  assert.equal(loaded.ok, false);
  assert.equal(loaded.code, 'FORBIDDEN_KEY');
  assert.equal(loaded.templates, undefined);
  assert.equal(JSON.stringify(loaded).includes(secret), false);
  assert.equal(JSON.stringify(loaded).includes(dir), false);
  assert.equal(/** @type {any} */ ({}).polluted, undefined);
  assert.equal(/** @type {any} */ (Object.prototype).polluted, undefined);

  const cli = spawnSync(
    process.execPath,
    [
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-lark-send.mjs'),
      '--list-templates',
      '--template-file',
      badFile,
    ],
    { encoding: 'utf8', env: { LARK_APP_SECRET: secret } },
  );
  assert.equal(cli.status, 2);
  assert.equal(JSON.parse(cli.stdout).code, 'FORBIDDEN_KEY');
  assert.equal(cli.stdout.includes(secret), false);
  assert.equal(cli.stderr.includes(secret), false);
  assert.equal(cli.stderr.includes(dir), false);
  assert.equal(cli.stderr.trim().split('\n').length, 1);
  assert.equal(/** @type {any} */ ({}).polluted, undefined);

  let thrown;
  try {
    createMcpServer({
      env: { LARK_APP_SECRET: secret },
      templateFile: badFile,
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof ExternalTemplateLoadError);
  assert.equal(thrown.cause_code, 'FORBIDDEN_KEY');
  assert.equal(JSON.stringify(thrown.errors).includes(secret), false);
  assert.equal(JSON.stringify(thrown.errors).includes(dir), false);
  assert.equal(/** @type {any} */ ({}).polluted, undefined);
  assert.equal(/** @type {any} */ (Object.prototype).polluted, undefined);
});

test('S2-T7 configured-first secrets scrub across CLI and MCP external list/schema/dry-run while preserving clean URLs and $schema', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-sec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = 'Bearer overlap secret phrase 123';
  const secretEncoded = encodeURIComponent(secret);
  const raw = baseDefinition();
  raw.template = 'security-surface';
  raw.description = `Surface ${secret} https://example.com/docs#ok`;
  raw.fields[1].hint = `Body hint ${secret}`;
  raw.fields[2].hint = `URL hint ${secret}`;
  raw.minimal_example.release_summary = 'example';
  raw.minimal_example = {
    request_id: 'req_security_surface_001',
    source_bot: 'security-bot',
    title_value: 'Title value',
    body: `Body ${secret}`,
    url: 'https://example.com/release#section',
  };
  const file = path.join(dir, 'surface.json');
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  const requestFile = path.join(dir, 'request.json');
  fs.writeFileSync(
    requestFile,
    JSON.stringify({
      request_id: 'req_security_surface_002',
      source_bot: `bot-${secret}`,
      title_value: 'Surface title',
      body: `Body with ${secret} token=literal-secret`,
      url: 'https://user:pass@example.com/release?token=abc&x=1#frag',
    }),
  );
  const env = { LARK_APP_SECRET: secret };
  const cliBin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-lark-send.mjs');
  const noLeak = (text) =>
    text.includes(secret) === false &&
    text.includes(secretEncoded) === false &&
    text.toLowerCase().includes(secretEncoded.toLowerCase()) === false;

  const cliList = spawnSync(process.execPath, [cliBin, '--list-templates', '--template-file', file], {
    encoding: 'utf8',
    env,
  });
  assert.equal(cliList.status, 0, cliList.stderr);
  assert.equal(noLeak(cliList.stdout), true);
  const cliListPayload = JSON.parse(cliList.stdout);
  const descriptor = cliListPayload.templates.find((entry) => entry.name === 'security-surface');
  assert.equal(descriptor.source, 'external');
  assert.equal(descriptor.description.includes('[REDACTED]'), true);
  assert.equal(descriptor.description.includes('https://example.com/docs#ok'), true);

  const cliSchema = spawnSync(
    process.execPath,
    [cliBin, '--template', 'security-surface', '--schema', '--template-file', file],
    { encoding: 'utf8', env },
  );
  assert.equal(cliSchema.status, 0, cliSchema.stderr);
  assert.equal(noLeak(cliSchema.stdout), true);
  const cliSchemaPayload = JSON.parse(cliSchema.stdout);
  assert.equal(cliSchemaPayload.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(cliSchemaPayload.minimal_example.url, 'https://example.com/release#section');

  const cliDryRun = spawnSync(
    process.execPath,
    [
      cliBin,
      '--template',
      'security-surface',
      '--request',
      requestFile,
      '--dry-run',
      '--json',
      '--template-file',
      file,
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(cliDryRun.status, 0, cliDryRun.stderr);
  assert.equal(noLeak(cliDryRun.stdout), true);
  assert.equal(noLeak(cliDryRun.stderr), true);
  assert.equal(cliDryRun.stdout.includes('literal-secret'), false);
  const cliDryRunPayload = JSON.parse(cliDryRun.stdout);
  assert.equal(cliDryRunPayload.ok, true);
  assert.equal(cliDryRunPayload.dry_run, true);
  assert.equal(cliDryRunPayload.template, 'security-surface');
  assert.equal(cliDryRunPayload.card.schema, '2.0');
  assert.ok(Array.isArray(cliDryRunPayload.blocks) && cliDryRunPayload.blocks.length > 0);
  assert.equal(JSON.stringify(cliDryRunPayload.blocks).includes('[REDACTED]'), true);
  const serialized = JSON.stringify(cliDryRunPayload);
  assert.equal(serialized.includes('user:pass'), false);
  assert.equal(serialized.includes('token=abc'), false);
  assert.equal(serialized.includes('#frag'), false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(serialized), false);

  const mcp = createMcpServer({ env, templateFile: file });
  const mcpList = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_decision_templates', arguments: {} },
  });
  assert.equal(noLeak(JSON.stringify(mcpList)), true);
  const mcpListPayload = mcpList.result.structuredContent;
  assert.equal(mcpListPayload.templates.find((entry) => entry.name === 'security-surface').source, 'external');
  const mcpSchema = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_decision_template_schema', arguments: { template: 'security-surface' } },
  });
  assert.equal(noLeak(JSON.stringify(mcpSchema)), true);
  assert.equal(mcpSchema.result.structuredContent.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  const mcpDryRun = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'security-surface',
        input: {
          request_id: 'req_security_surface_003',
          source_bot: 'security-bot',
          title_value: 'Surface title',
          body: `Body with ${secret} token=literal-secret`,
          url: 'https://example.com/release#section',
        },
        dry_run: true,
      },
    },
  });
  assert.equal(noLeak(JSON.stringify(mcpDryRun)), true);
  assert.equal(JSON.stringify(mcpDryRun).includes('literal-secret'), false);
  assert.equal(mcpDryRun.result.structuredContent.ok, true);
  assert.equal(mcpDryRun.result.structuredContent.request.allow_input, false);
});
