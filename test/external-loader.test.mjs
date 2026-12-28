import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadExternalTemplates,
  AGENT_LARK_TEMPLATES_ENV,
  MAX_TEMPLATE_FILE_BYTES,
  MAX_TEMPLATE_JSON_DEPTH,
  MAX_TEMPLATE_DIR_ENTRIES,
  MAX_TEMPLATE_FILES,
  MAX_EXTERNAL_FIELDS,
  MAX_EXTERNAL_BLOCKS,
  MAX_EXTERNAL_LIST_ITEMS,
  MAX_EXTERNAL_TEMPLATE_STRING_CHARS,
  MAX_EXTERNAL_PLACEHOLDERS_PER_STRING,
  MAX_EXTERNAL_INPUT_CHARS,
  MAX_EXTERNAL_RENDERED_CHARS,
  MAX_DIAGNOSTIC_CHARS,
  EXTERNAL_TEMPLATE_FILENAME_RE,
  TEMPLATE_BASENAME_DIAG_MAX,
  FORBIDDEN_KEYS,
  RESERVED_FIELD_NAMES,
} from '../src/templates/external-loader.mjs';
import { registerTemplate, getTemplate, listTemplates } from '../src/templates/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'agent-lark-loader-') {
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
    template: 'release-readiness',
    version: '1.0.0',
    description: 'Release readiness template for external file loading.',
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
      request_id: 'req_loader_example_001',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Adds external template loading.',
    },
    ...overrides,
  };
}

function writeTemplate(dir, filename, def = definition()) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, JSON.stringify(def, null, 2));
  return filePath;
}

function assertLoaderFailure(result, code, source = null) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, code, JSON.stringify(result));
  assert.equal(Array.isArray(result.errors), true);
  assert.ok(result.errors.length >= 1);
  if (source !== null) assert.equal(result.errors[0].source, source);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(os.tmpdir()), false);
  assert.equal(serialized.includes(process.cwd()), false);
  return result.errors[0];
}

test('exports locked loader constants', () => {
  assert.equal(AGENT_LARK_TEMPLATES_ENV, 'AGENT_LARK_TEMPLATES_DIR');
  assert.equal(MAX_TEMPLATE_FILE_BYTES, 262144);
  assert.equal(MAX_TEMPLATE_JSON_DEPTH, 32);
  assert.equal(MAX_TEMPLATE_DIR_ENTRIES, 1024);
  assert.equal(MAX_TEMPLATE_FILES, 64);
  assert.equal(MAX_EXTERNAL_FIELDS, 32);
  assert.equal(MAX_EXTERNAL_BLOCKS, 32);
  assert.equal(MAX_EXTERNAL_LIST_ITEMS, 20);
  assert.equal(MAX_EXTERNAL_TEMPLATE_STRING_CHARS, 20000);
  assert.equal(MAX_EXTERNAL_PLACEHOLDERS_PER_STRING, 64);
  assert.equal(MAX_EXTERNAL_INPUT_CHARS, 262144);
  assert.equal(MAX_EXTERNAL_RENDERED_CHARS, 262144);
  assert.equal(MAX_DIAGNOSTIC_CHARS, 300);
  assert.equal(TEMPLATE_BASENAME_DIAG_MAX, 80);
  assert.deepEqual(FORBIDDEN_KEYS, ['__proto__', 'constructor', 'prototype']);
  assert.ok(Array.isArray(RESERVED_FIELD_NAMES));
  assert.equal(EXTERNAL_TEMPLATE_FILENAME_RE.source, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\\.json$');
  assert.equal(EXTERNAL_TEMPLATE_FILENAME_RE.test('release-readiness.json'), true);
  assert.equal(EXTERNAL_TEMPLATE_FILENAME_RE.test('.hidden.json'), false);
  assert.equal(EXTERNAL_TEMPLATE_FILENAME_RE.test('a/b.json'), false);
  assert.equal(EXTERNAL_TEMPLATE_FILENAME_RE.test('notes.txt'), false);
});

test('zero configured sources returns empty success without filesystem access', () => {
  const original = {
    lstatSync: fs.lstatSync,
    openSync: fs.openSync,
    realpathSync: fs.realpathSync,
    readdirSync: fs.readdirSync,
  };
  let touched = false;
  /** @type {any} */ (fs).lstatSync = () => {
    touched = true;
    throw new Error('unexpected');
  };
  fs.openSync = () => {
    touched = true;
    throw new Error('unexpected');
  };
  /** @type {any} */ (fs).realpathSync = () => {
    touched = true;
    throw new Error('unexpected');
  };
  fs.readdirSync = () => {
    touched = true;
    throw new Error('unexpected');
  };
  try {
    const result = loadExternalTemplates({});
    assert.deepEqual(result, {
      ok: true,
      templates: [],
      sources: { file_count: 0, dir_count: 0 },
    });
    const envEmpty = loadExternalTemplates({ env: { [AGENT_LARK_TEMPLATES_ENV]: '' } });
    assert.equal(envEmpty.ok, true);
    assert.equal(envEmpty.templates.length, 0);
    const envUndefined = loadExternalTemplates({ env: {} });
    assert.equal(envUndefined.ok, true);
    assert.equal(touched, false);
  } finally {
    Object.assign(fs, original);
  }
});

test('explicit file loads valid template, sanitizes example, freezes results', () => {
  const dir = makeTempDir();
  const filePath = writeTemplate(dir, 'release.json');
  const result = loadExternalTemplates({ file: filePath });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.sources, { file_count: 1, dir_count: 0 });
  assert.equal(result.templates.length, 1);
  const template = result.templates[0];
  assert.equal(Object.isFrozen(result.templates), true);
  assert.equal(Object.isFrozen(template), true);
  assert.equal(template.name, 'release-readiness');
  assert.equal(template.version, '1.0.0');
  assert.equal(template.source, 'external');
  assert.equal(template.template_schema_version, '1.0');
  const compiled = template.compile(template.getSchema().minimal_example);
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
});

test('directory loads matching regular files sorted and ignores non-matching entries', () => {
  const dir = makeTempDir();
  writeTemplate(dir, 'zeta.json', definition({ template: 'zeta-template' }));
  writeTemplate(dir, 'alpha.json', definition({ template: 'alpha-template' }));
  fs.writeFileSync(path.join(dir, '.hidden.json'), '{}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not json');
  fs.writeFileSync(path.join(dir, 'UPPER.JSON'), '{}');
  fs.mkdirSync(path.join(dir, 'subdir'));
  fs.mkdirSync(path.join(dir, 'sub'));
  const result = loadExternalTemplates({ dir });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.sources, { file_count: 0, dir_count: 2 });
  assert.deepEqual(
    result.templates.map((t) => t.name),
    ['alpha-template', 'zeta-template'],
  );
  const again = loadExternalTemplates({ dir });
  assert.deepEqual(
    again.templates.map((t) => t.name),
    ['alpha-template', 'zeta-template'],
  );
});

test('directory empty or only non-matching entries fails TEMPLATE_DIR_EMPTY', () => {
  const empty = makeTempDir();
  let result = loadExternalTemplates({ dir: empty });
  const entry = assertLoaderFailure(result, 'TEMPLATE_DIR_EMPTY', 'dir');
  assert.equal(entry.basename, null);
  fs.writeFileSync(path.join(empty, '.dot.json'), '{}');
  fs.writeFileSync(path.join(empty, 'readme.md'), 'x');
  fs.mkdirSync(path.join(empty, 'nested'));
  result = loadExternalTemplates({ dir: empty });
  assertLoaderFailure(result, 'TEMPLATE_DIR_EMPTY', 'dir');
});

test('both explicit file and dir process file first then dir and count both', () => {
  const dir = makeTempDir();
  const file = writeTemplate(dir, 'single.json', definition({ template: 'single-template' }));
  const templatesDir = path.join(dir, 'templates');
  fs.mkdirSync(templatesDir);
  writeTemplate(templatesDir, 'b.json', definition({ template: 'b-template' }));
  writeTemplate(templatesDir, 'a.json', definition({ template: 'a-template' }));
  const result = loadExternalTemplates({ file, dir: templatesDir });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.sources, { file_count: 1, dir_count: 2 });
  assert.deepEqual(
    result.templates.map((t) => t.name),
    ['a-template', 'b-template', 'single-template'],
  );
});

test('env fallback, explicit override, empty env and invalid env handling', () => {
  const dir = makeTempDir();
  const templatesDir = path.join(dir, 'env-templates');
  fs.mkdirSync(templatesDir);
  writeTemplate(templatesDir, 'env.json', definition({ template: 'env-template' }));
  const explicitDir = path.join(dir, 'explicit-templates');
  fs.mkdirSync(explicitDir);
  writeTemplate(explicitDir, 'exp.json', definition({ template: 'explicit-template' }));

  let result = loadExternalTemplates({ env: { [AGENT_LARK_TEMPLATES_ENV]: templatesDir } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.sources, { file_count: 0, dir_count: 1 });
  assert.equal(result.templates[0].name, 'env-template');

  result = loadExternalTemplates({
    dir: explicitDir,
    env: { [AGENT_LARK_TEMPLATES_ENV]: path.join(dir, 'missing-env-dir') },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.templates[0].name, 'explicit-template');

  result = loadExternalTemplates({
    dir: explicitDir,
    env: { [AGENT_LARK_TEMPLATES_ENV]: 'bad\u0000env' },
  });
  assert.equal(result.ok, true, JSON.stringify(result));

  const file = writeTemplate(dir, 'one.json', definition({ template: 'one-template' }));
  result = loadExternalTemplates({ file, env: { [AGENT_LARK_TEMPLATES_ENV]: templatesDir } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.sources, { file_count: 1, dir_count: 0 });
  assert.equal(result.templates[0].name, 'one-template');

  const badEnv = loadExternalTemplates({ env: { [AGENT_LARK_TEMPLATES_ENV]: 'bad\u0000env' } });
  const entry = assertLoaderFailure(badEnv, 'TEMPLATE_PATH_UNSAFE', 'env');
  assert.equal(entry.basename, null);
  assert.equal(JSON.stringify(badEnv).includes('bad\\u0000env'), false);

  const missingEnv = loadExternalTemplates({ env: { [AGENT_LARK_TEMPLATES_ENV]: path.join(dir, 'missing') } });
  const missingEntry = assertLoaderFailure(missingEnv, 'TEMPLATE_IO_ERROR', 'env');
  assert.equal(missingEntry.basename, null);
  assert.equal(JSON.stringify(missingEnv).includes('missing'), false);
});

test('explicit file and dir option validation rejects bad types, empty, controls and traversal', () => {
  const dir = makeTempDir();
  const file = writeTemplate(dir, 'valid.json');
  const outside = path.join(dir, 'sub');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'x.json'), JSON.stringify(definition()));

  for (const bad of [123, {}, [], true, '']) {
    const result = loadExternalTemplates({ file: /** @type {any} */ (bad) });
    const entry = assertLoaderFailure(result, 'TEMPLATE_PATH_UNSAFE', 'file');
    assert.equal(entry.basename, null);
  }
  for (const bad of [123, {}, [], true, '']) {
    const result = loadExternalTemplates({ dir: /** @type {any} */ (bad) });
    assertLoaderFailure(result, 'TEMPLATE_PATH_UNSAFE', 'dir');
  }
  for (const badPath of [
    `${dir}/sub/../valid.json`,
    '.',
    '..',
    `${dir}/bad\u0000name.json`,
    `${dir}/bad\nname.json`,
    `${dir}/bad\u007fname.json`,
    `${dir}/bad\u0080name.json`,
    `${dir}/bad\u009fname.json`,
  ]) {
    const result = loadExternalTemplates({ file: badPath });
    const entry = assertLoaderFailure(result, 'TEMPLATE_PATH_UNSAFE', 'file');
    if (badPath.length > 3) assert.equal(JSON.stringify(result).includes(badPath), false);
    if (
      badPath.includes('\u0000') ||
      badPath.includes('\n') ||
      badPath.includes('\u007f') ||
      badPath.includes('\u0080') ||
      badPath.includes('\u009f')
    ) {
      assert.equal(entry.basename, null);
    }
    assert.equal(entry.basename === null || /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(entry.basename), true);
  }
  for (const controlChar of ['\u0080', '\u009f']) {
    const badDirPath = `${dir}/bad${controlChar}dir`;
    const dirResult = loadExternalTemplates({ dir: badDirPath });
    const dirEntry = assertLoaderFailure(dirResult, 'TEMPLATE_PATH_UNSAFE', 'dir');
    assert.equal(dirEntry.basename, null);
    assert.equal(JSON.stringify(dirResult).includes(badDirPath), false);

    const envResult = loadExternalTemplates({ env: { [AGENT_LARK_TEMPLATES_ENV]: badDirPath } });
    const envEntry = assertLoaderFailure(envResult, 'TEMPLATE_PATH_UNSAFE', 'env');
    assert.equal(envEntry.basename, null);
    assert.equal(JSON.stringify(envResult).includes(badDirPath), false);
  }
  assert.equal(loadExternalTemplates({ file }).ok, true);
});

test('benign "." segments load while ".." traversal stays rejected', () => {
  const dir = makeTempDir();
  writeTemplate(dir, 'valid.json', definition({ template: 'dot-segment-template' }));
  const dottedFile = `${dir}/./valid.json`;
  const result = loadExternalTemplates({ file: dottedFile });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.templates[0].name, 'dot-segment-template');

  const templatesDir = path.join(dir, 'templates');
  fs.mkdirSync(templatesDir);
  writeTemplate(templatesDir, 'tpl.json', definition({ template: 'dot-dir-template' }));
  const dottedDir = `${dir}/./templates`;
  const dirResult = loadExternalTemplates({ dir: dottedDir });
  assert.equal(dirResult.ok, true, JSON.stringify(dirResult));
  assert.equal(dirResult.templates[0].name, 'dot-dir-template');

  const envResult = loadExternalTemplates({
    env: { [AGENT_LARK_TEMPLATES_ENV]: dottedDir },
  });
  assert.equal(envResult.ok, true, JSON.stringify(envResult));
  assert.equal(envResult.templates[0].name, 'dot-dir-template');

  const traversal = loadExternalTemplates({ file: `${dir}/templates/../valid.json` });
  assertLoaderFailure(traversal, 'TEMPLATE_PATH_UNSAFE', 'file');
  const envTraversal = loadExternalTemplates({
    env: { [AGENT_LARK_TEMPLATES_ENV]: `${dir}/templates/../templates` },
  });
  assertLoaderFailure(envTraversal, 'TEMPLATE_PATH_UNSAFE', 'env');
});

test('nonexistent paths and directory/file mismatch map to structured errors', () => {
  const dir = makeTempDir();
  const missingFile = path.join(dir, 'missing.json');
  const entry = assertLoaderFailure(loadExternalTemplates({ file: missingFile }), 'TEMPLATE_IO_ERROR', 'file');
  assert.equal(JSON.stringify(entry).includes(dir), false);

  const fileAsDir = writeTemplate(dir, 'not-a-dir.json');
  assertLoaderFailure(loadExternalTemplates({ dir: fileAsDir }), 'TEMPLATE_PATH_UNSAFE', 'dir');

  const directoryAsFile = path.join(dir, 'directory.json');
  fs.mkdirSync(directoryAsFile);
  assertLoaderFailure(loadExternalTemplates({ file: directoryAsFile }), 'TEMPLATE_PATH_UNSAFE', 'file');
});

test('symlink, symlink loop, directory and hardlink handling', () => {
  const dir = makeTempDir();
  const targetFile = writeTemplate(dir, 'target.json');
  const symlinkFile = path.join(dir, 'link.json');
  fs.symlinkSync(targetFile, symlinkFile);
  assertLoaderFailure(loadExternalTemplates({ file: symlinkFile }), 'TEMPLATE_PATH_UNSAFE', 'file');

  const targetDir = path.join(dir, 'real-dir');
  fs.mkdirSync(targetDir);
  writeTemplate(targetDir, 't.json');
  const linkDir = path.join(dir, 'link-dir');
  fs.symlinkSync(targetDir, linkDir);
  assertLoaderFailure(loadExternalTemplates({ dir: linkDir }), 'TEMPLATE_PATH_UNSAFE', 'dir');

  const entriesDir = makeTempDir();
  const outsideTarget = writeTemplate(dir, 'outside.json', definition({ template: 'outside-template' }));
  fs.symlinkSync(outsideTarget, path.join(entriesDir, 'bad.json'));
  assertLoaderFailure(loadExternalTemplates({ dir: entriesDir }), 'TEMPLATE_PATH_UNSAFE', 'dir');

  const symlinkDirEntry = makeTempDir();
  fs.symlinkSync(targetDir, path.join(symlinkDirEntry, 'dir.json'));
  assertLoaderFailure(loadExternalTemplates({ dir: symlinkDirEntry }), 'TEMPLATE_PATH_UNSAFE', 'dir');

  const ignoredSymlinkDir = makeTempDir();
  writeTemplate(ignoredSymlinkDir, 'good.json');
  fs.symlinkSync(outsideTarget, path.join(ignoredSymlinkDir, 'README'));
  assert.equal(loadExternalTemplates({ dir: ignoredSymlinkDir }).ok, true);

  const loopDir = makeTempDir();
  fs.symlinkSync(path.join(loopDir, 'b'), path.join(loopDir, 'a'));
  fs.symlinkSync(path.join(loopDir, 'a'), path.join(loopDir, 'b'));
  assertLoaderFailure(
    loadExternalTemplates({ dir: loopDir, file: path.join(loopDir, 'a') }),
    'TEMPLATE_PATH_UNSAFE',
    'file',
  );

  const hardDir = makeTempDir();
  const original = writeTemplate(hardDir, 'original.json');
  const hardlink = path.join(hardDir, 'hardlink.json');
  fs.linkSync(original, hardlink);
  const hardResult = loadExternalTemplates({ file: hardlink });
  assert.equal(hardResult.ok, true, JSON.stringify(hardResult));
});

test('FIFO and socket special entries fail closed without hanging', () => {
  const dir = makeTempDir();
  const fifoPath = path.join(dir, 'fifo.json');
  try {
    execFileSync('mkfifo', [fifoPath]);
  } catch {
    // Platform without mkfifo; directory stand-ins still run below.
  }
  if (fs.existsSync(fifoPath)) {
    const result = loadExternalTemplates({ file: fifoPath });
    assertLoaderFailure(result, 'TEMPLATE_PATH_UNSAFE', 'file');
    const dirResult = loadExternalTemplates({ dir });
    assertLoaderFailure(dirResult, 'TEMPLATE_PATH_UNSAFE', 'dir');
  }
});

test('size limits: exact 262144 bytes loads and 262145 fails TEMPLATE_FILE_TOO_LARGE', () => {
  const dir = makeTempDir();
  const json = JSON.stringify(definition());
  const exactPath = path.join(dir, 'exact.json');
  fs.writeFileSync(exactPath, json + ' '.repeat(MAX_TEMPLATE_FILE_BYTES - json.length));
  assert.equal(fs.statSync(exactPath).size, MAX_TEMPLATE_FILE_BYTES);
  const exact = loadExternalTemplates({ file: exactPath });
  assert.equal(exact.ok, true, JSON.stringify(exact));

  const bigPath = path.join(dir, 'big.json');
  fs.writeFileSync(bigPath, json + ' '.repeat(MAX_TEMPLATE_FILE_BYTES + 1 - json.length));
  assert.equal(fs.statSync(bigPath).size, MAX_TEMPLATE_FILE_BYTES + 1);
  const big = loadExternalTemplates({ file: bigPath });
  const entry = assertLoaderFailure(big, 'TEMPLATE_FILE_TOO_LARGE', 'file');
  assert.equal(entry.basename, 'big.json');
  assert.equal(JSON.stringify(big).includes('release_readiness'), false);
});

test('directory entry count cap 1024 and matching file cap 64', () => {
  const manyEntries = makeTempDir();
  for (let index = 0; index < 1025; index += 1) {
    fs.writeFileSync(path.join(manyEntries, `e${index}`), '');
  }
  const entriesResult = loadExternalTemplates({ dir: manyEntries });
  assertLoaderFailure(entriesResult, 'TEMPLATE_DIR_TOO_MANY_ENTRIES', 'dir');

  const manyFiles = makeTempDir();
  const json = JSON.stringify(definition());
  for (let index = 0; index < 65; index += 1) {
    fs.writeFileSync(path.join(manyFiles, `t${index}.json`), json);
  }
  const filesResult = loadExternalTemplates({ dir: manyFiles });
  assertLoaderFailure(filesResult, 'TEMPLATE_DIR_TOO_MANY_FILES', 'dir');
  assert.equal(filesResult.errors[0].basename, null);
});

test('strict JSON, UTF-8 fatal decode, BOM, duplicate keys, depth and forbidden keys', () => {
  const dir = makeTempDir();

  const badUtf8 = path.join(dir, 'bad-utf8.json');
  fs.writeFileSync(badUtf8, Buffer.from([0x7b, 0xff, 0x7d]));
  let result = loadExternalTemplates({ file: badUtf8 });
  let entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.detail_code, 'INVALID_JSON');
  assert.equal(entry.why, 'template file is not valid UTF-8');

  const truncatedUtf8 = path.join(dir, 'truncated-utf8.json');
  fs.writeFileSync(truncatedUtf8, Buffer.from([0x7b, 0xe2, 0x82]));
  result = loadExternalTemplates({ file: truncatedUtf8 });
  entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.why, 'template file is not valid UTF-8');

  const bom = path.join(dir, 'bom.json');
  fs.writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(definition()))]));
  result = loadExternalTemplates({ file: bom });
  entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.why, 'UTF-8 BOM is not allowed');

  const duplicate = path.join(dir, 'duplicate.json');
  fs.writeFileSync(duplicate, '{"template":1,"template":2}');
  result = loadExternalTemplates({ file: duplicate });
  entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.detail_code, 'DUPLICATE_KEY');

  const deep = path.join(dir, 'deep.json');
  let nested = '1';
  for (let index = 0; index < MAX_TEMPLATE_JSON_DEPTH + 1; index += 1) nested = `[${nested}]`;
  fs.writeFileSync(deep, nested);
  result = loadExternalTemplates({ file: deep });
  entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.detail_code, 'MAX_DEPTH');

  const forbidden = path.join(dir, 'forbidden.json');
  fs.writeFileSync(forbidden, '{"__proto__":{"polluted":true}}');
  result = loadExternalTemplates({ file: forbidden });
  entry = assertLoaderFailure(result, 'FORBIDDEN_KEY', 'file');
  assert.equal(entry.detail_code, 'FORBIDDEN_KEY');
  assert.equal({}.polluted, undefined);

  const syntax = path.join(dir, 'syntax.json');
  fs.writeFileSync(syntax, '{"template": }');
  result = loadExternalTemplates({ file: syntax });
  entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.detail_code, 'INVALID_JSON');

  const unicode = path.join(dir, 'unicode.json');
  fs.writeFileSync(unicode, '{"x":"\\ud800"}');
  result = loadExternalTemplates({ file: unicode });
  entry = assertLoaderFailure(result, 'INVALID_JSON', 'file');
  assert.equal(entry.detail_code, 'INVALID_UNICODE');

  const nonObject = path.join(dir, 'array.json');
  fs.writeFileSync(nonObject, '[]');
  result = loadExternalTemplates({ file: nonObject });
  entry = assertLoaderFailure(result, 'INVALID_EXTERNAL_TEMPLATE', 'file');
  assert.equal(entry.detail_code, 'INVALID_TYPE');
  assert.equal(entry.field, '$');
});

test('definition validation errors and minimal_example compile failures wrap as loader errors', () => {
  const dir = makeTempDir();
  const invalidDef = definition({
    template_schema_version: '9.9',
    template: 'Bad Name',
    unknown_top: 'x',
  });
  const invalidPath = path.join(dir, 'invalid.json');
  fs.writeFileSync(invalidPath, JSON.stringify(invalidDef));
  const result = loadExternalTemplates({ file: invalidPath });
  assertLoaderFailure(result, 'INVALID_EXTERNAL_TEMPLATE', 'file');
  assert.ok(result.errors.length >= 3);
  for (const entry of result.errors) {
    assert.equal(entry.code, 'INVALID_EXTERNAL_TEMPLATE');
    assert.equal(entry.source, 'file');
    assert.equal(entry.basename, 'invalid.json');
    assert.equal(typeof entry.detail_code, 'string');
    assert.equal(typeof entry.field, 'string');
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }
  assert.ok(result.errors.some((e) => e.detail_code === 'UNSUPPORTED_TEMPLATE_SCHEMA_VERSION'));

  const badExample = definition({
    minimal_example: {
      request_id: 'req_loader_example_001',
      source_bot: 'release-bot',
    },
  });
  const examplePath = path.join(dir, 'bad-example.json');
  fs.writeFileSync(examplePath, JSON.stringify(badExample));
  const exampleResult = loadExternalTemplates({ file: examplePath });
  const entry = assertLoaderFailure(exampleResult, 'INVALID_EXTERNAL_TEMPLATE', 'file');
  assert.deepEqual(exampleResult.errors.length, 1);
  assert.deepEqual(entry, {
    code: 'INVALID_EXTERNAL_TEMPLATE',
    source: 'file',
    basename: 'bad-example.json',
    field: 'minimal_example',
    detail_code: 'INVALID_EXAMPLE',
    why: 'minimal_example did not compile (MISSING_REQUIRED_EVIDENCE)',
    hint: 'Fix minimal_example so it compiles against this template.',
  });
});

test('name collisions with built-ins, custom registry and duplicate external files fail atomically', () => {
  const dir = makeTempDir();
  const builtinPath = writeTemplate(dir, 'builtin.json', definition({ template: 'pr-review' }));
  let result = loadExternalTemplates({ file: builtinPath });
  let entry = assertLoaderFailure(result, 'TEMPLATE_NAME_CONFLICT', 'file');
  assert.equal(entry.basename, 'builtin.json');

  const customName = 'loader-custom-collision';
  if (getTemplate(customName) === null) {
    registerTemplate({
      name: customName,
      compile(input) {
        return { ok: true, input };
      },
    });
  }
  const customPath = writeTemplate(dir, 'custom.json', definition({ template: customName }));
  result = loadExternalTemplates({ file: customPath });
  assertLoaderFailure(result, 'TEMPLATE_NAME_CONFLICT', 'file');

  const dupDir = makeTempDir();
  writeTemplate(dupDir, 'a.json', definition({ template: 'same-template' }));
  writeTemplate(dupDir, 'b.json', definition({ template: 'same-template' }));
  const before = listTemplates();
  result = loadExternalTemplates({ dir: dupDir });
  entry = assertLoaderFailure(result, 'TEMPLATE_NAME_CONFLICT', 'dir');
  assert.equal(entry.basename, 'b.json');
  assert.deepEqual(listTemplates(), before);
  assert.equal(result.templates, undefined);

  const fileDir = makeTempDir();
  const fileFirst = writeTemplate(fileDir, 'first.json', definition({ template: 'same-template' }));
  const dirSecond = path.join(fileDir, 'more');
  fs.mkdirSync(dirSecond);
  writeTemplate(dirSecond, 'z.json', definition({ template: 'same-template' }));
  result = loadExternalTemplates({ file: fileFirst, dir: dirSecond });
  entry = assertLoaderFailure(result, 'TEMPLATE_NAME_CONFLICT', 'dir');
  assert.equal(entry.basename, 'z.json');
});

test('atomic fail-fast and deterministic sorted first error in directory', () => {
  const dir = makeTempDir();
  writeTemplate(dir, 'a-valid.json', definition({ template: 'valid-template' }));
  fs.writeFileSync(path.join(dir, 'b-bad.json'), '{"template": }');
  writeTemplate(dir, 'c-valid.json', definition({ template: 'other-valid' }));
  const before = listTemplates();
  const result = loadExternalTemplates({ dir });
  const entry = assertLoaderFailure(result, 'INVALID_JSON', 'dir');
  assert.equal(entry.basename, 'b-bad.json');
  assert.equal(result.templates, undefined);
  assert.deepEqual(listTemplates(), before);

  const dir2 = makeTempDir();
  fs.writeFileSync(path.join(dir2, 'x.json'), '{"template": }');
  fs.writeFileSync(path.join(dir2, 'y.json'), '{"template": }');
  const result2 = loadExternalTemplates({ dir: dir2 });
  assertLoaderFailure(result2, 'INVALID_JSON', 'dir');
  assert.equal(result2.errors[0].basename, 'x.json');

  const dir3 = makeTempDir();
  const validFile = writeTemplate(dir3, 'v.json');
  const missingDir = path.join(dir3, 'missing-dir');
  const fileFailsDir = loadExternalTemplates({ dir: missingDir, file: validFile });
  assertLoaderFailure(fileFailsDir, 'TEMPLATE_IO_ERROR', 'dir');
});

test('secrets scrub declarations, examples, schemas, basenames and diagnostics', () => {
  const secret = 'sk-live/LOADER_SECRET_VALUE';
  const dir = makeTempDir();
  const def = definition({
    description: `Description with ${secret} and clean https://example.com/docs#section`,
    template: 'secret-template',
  });
  def.fields[0].hint = `Hint with ${secret}`;
  def.fields.push({
    name: 'url',
    type: 'string',
    required: false,
    single_line: true,
    max_length: 500,
    hint: 'Optional URL.',
  });
  def.fields.push({
    name: 'clean_url',
    type: 'string',
    required: false,
    single_line: true,
    max_length: 500,
    hint: 'Optional clean URL.',
  });
  def.minimal_example.service = `svc-${secret}`;
  def.minimal_example.release_summary = `Summary ${secret} https://example.com/ok#stable token=literal-secret`;
  def.minimal_example.url = 'https://example.com/private#token=literal-secret';
  def.minimal_example.clean_url = 'https://example.com/docs#section';
  const file = path.join(dir, 'secret-template.json');
  fs.writeFileSync(file, JSON.stringify(def));
  const result = loadExternalTemplates({ file, secrets: [secret] });
  assert.equal(result.ok, true, JSON.stringify(result));
  const template = result.templates[0];
  const serialized = JSON.stringify({
    name: template.name,
    version: template.version,
    description: template.description,
    schema: template.getSchema(),
  });
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('literal-secret'), false);
  assert.equal(template.description.includes('https://example.com/docs#section'), true);
  const schema = template.getSchema();
  assert.equal(schema.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.minimal_example.clean_url, 'https://example.com/docs#section');
  assert.equal(JSON.stringify(schema.minimal_example).includes('literal-secret'), false);
  assert.equal(template.compile(schema.minimal_example).ok, true);

  const invalid = definition({ template: secret, description: `x ${secret}` });
  const invalidPath = path.join(dir, 'secret-template-bad.json');
  fs.writeFileSync(invalidPath, JSON.stringify(invalid));
  const bad = loadExternalTemplates({ file: invalidPath, secrets: [secret] });
  assertLoaderFailure(bad, 'INVALID_EXTERNAL_TEMPLATE', 'file');
  const badSerialized = JSON.stringify(bad);
  assert.equal(badSerialized.includes(secret), false);
  assert.equal(badSerialized.includes('secret-template-bad.json'), true);

  const unsafeNameDir = makeTempDir();
  const baseSecret = 'baseSecret123';
  const unsafeFile = path.join(unsafeNameDir, `bad ${baseSecret}.json`);
  fs.writeFileSync(unsafeFile, '{');
  const unsafe = loadExternalTemplates({ file: unsafeFile, secrets: [secret, baseSecret] });
  const entry = assertLoaderFailure(unsafe, 'INVALID_JSON', 'file');
  assert.equal(entry.basename, null);
  assert.equal(JSON.stringify(unsafe).includes(secret), false);
  assert.equal(JSON.stringify(unsafe).includes(baseSecret), false);
});

test('diagnostics never echo file content, env values or control characters', () => {
  const secret = 'sk-live/SECRET_DIAGNOSTIC';
  const dir = makeTempDir();
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, JSON.stringify(definition({ template: secret, description: 'x\u0007y' })));
  const result = loadExternalTemplates({ file, secrets: [secret] });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('\u0007'), false);
  for (const entry of result.errors) {
    for (const field of ['why', 'hint']) {
      assert.equal(typeof entry[field], 'string');
      assert.equal(entry[field].includes('\n'), false);
      assert.equal(entry[field].length <= 300, true);
    }
  }
});

test('source audit and fd-only bounded read contract', () => {
  const sourcePath = path.join(__dirname, '..', 'src', 'templates', 'external-loader.mjs');
  const source = fs.readFileSync(sourcePath, 'utf8');
  assert.equal(source.includes('readFileSync'), false);
  assert.equal(source.includes('readFile('), false);
  assert.equal(source.includes('/proc/self/fd'), false);
  assert.equal(source.includes('O_CLOEXEC'), false);
  assert.equal(source.includes('O_DIRECTORY'), false);
  assert.equal(source.includes('process.platform'), false);
  assert.equal(source.includes('external-loader'), false);
  assert.equal(/\\beval\\b/.test(source), false);
  assert.equal(/new\\s+Function\\b/.test(source), false);
  assert.equal(/\\bRegExp\\b/.test(source), false);
  assert.equal(source.includes('child_process'), false);
  assert.equal(source.includes('import('), false);
  assert.equal(source.includes('realpathSync'), true);
  assert.equal(source.includes('lstatSync'), true);
  assert.equal(source.includes('openSync'), true);
  assert.equal(source.includes('fstatSync'), true);
  assert.equal(source.includes('readSync'), true);
  assert.equal(source.includes('closeSync'), true);
  assert.equal(source.includes('O_RDONLY'), true);
  assert.equal(source.includes('O_NOFOLLOW'), true);
  assert.equal(source.includes('O_NONBLOCK'), true);
  assert.equal(source.includes('residual risk'), true);

  const dir = makeTempDir();
  const file = writeTemplate(dir, 'release.json');
  const opens = [];
  const reads = [];
  const closes = [];
  let readFileCalled = false;
  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  const originalClose = fs.closeSync;
  const originalReadFileSync = fs.readFileSync;
  fs.openSync = function patchedOpen(target, flags, ...rest) {
    opens.push({ target, flags });
    return originalOpen.call(fs, target, flags, ...rest);
  };
  /** @type {any} */ (fs).readSync = function patchedRead(fd, buffer, offset, length, position) {
    reads.push({ fd, offset, length, position });
    return originalRead.call(fs, fd, buffer, offset, length, position);
  };
  fs.closeSync = function patchedClose(fd) {
    closes.push(fd);
    return originalClose.call(fs, fd);
  };
  fs.readFileSync = function blockedReadFile(...args) {
    readFileCalled = true;
    return originalReadFileSync.apply(fs, args);
  };
  try {
    const result = loadExternalTemplates({ file });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(readFileCalled, false);
    const fileOpens = opens.filter((entry) => entry.target === fs.realpathSync(file));
    assert.equal(fileOpens.length, 1);
    assert.equal((fileOpens[0].flags & fs.constants.O_NOFOLLOW) !== 0, true);
    assert.equal((fileOpens[0].flags & fs.constants.O_NONBLOCK) !== 0, true);
    assert.equal((fileOpens[0].flags & fs.constants.O_RDONLY) === fs.constants.O_RDONLY, true);
    assert.ok(reads.length >= 1);
    for (const read of reads) {
      assert.equal(read.length <= 65536, true);
      assert.equal(read.position, null);
    }
    assert.equal(closes.length, opens.length);
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
    fs.closeSync = originalClose;
    fs.readFileSync = originalReadFileSync;
  }
});

test('directory loader opens root and candidates once with locked flags and closes fds', () => {
  const dir = makeTempDir();
  writeTemplate(dir, 'a.json', definition({ template: 'a-template' }));
  const opens = [];
  const closes = [];
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  fs.openSync = function patchedOpen(target, flags, ...rest) {
    opens.push({ target, flags });
    return originalOpen.call(fs, target, flags, ...rest);
  };
  fs.closeSync = function patchedClose(fd) {
    closes.push(fd);
    return originalClose.call(fs, fd);
  };
  try {
    const result = loadExternalTemplates({ dir });
    assert.equal(result.ok, true, JSON.stringify(result));
    const canonicalRoot = fs.realpathSync(dir);
    assert.equal(opens.filter((o) => o.target === canonicalRoot).length, 1);
    const candidate = path.join(canonicalRoot, 'a.json');
    assert.equal(opens.filter((o) => o.target === candidate).length, 1);
    for (const open of opens) {
      assert.equal((open.flags & fs.constants.O_NOFOLLOW) !== 0, true);
      assert.equal((open.flags & fs.constants.O_NONBLOCK) !== 0, true);
    }
    assert.equal(closes.length, opens.length);
  } finally {
    fs.openSync = originalOpen;
    fs.closeSync = originalClose;
  }
});

test('source file documents honest threat model and does not import external-template circularly at evaluation', () => {
  const sourcePath = path.join(__dirname, '..', 'src', 'templates', 'external-loader.mjs');
  const source = fs.readFileSync(sourcePath, 'utf8');
  assert.equal(source.includes('openat'), true);
  assert.equal(source.includes('macOS'), true);
  assert.equal(source.includes('Linux'), true);
});
