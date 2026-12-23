import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runGuard as runTypecheck } from '../scripts/typecheck-gate.mjs';
import { runGuard as runLint } from '../scripts/lint-gate.mjs';
import { runGuard as runBuild } from '../scripts/build-gate.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEBUG_STATEMENT = ['debug', 'ger'].join('');
const FOCUSED_TEST = ['test', '.on' + 'ly(', "'x', () => {});", ''].join('');
const FOCUSED_OPTION_TEST = ['test', "('y', { on" + 'ly: true }, () => {});', ''].join('');
const FOCUSED_STRING = ['.on', 'ly('].join('');

async function withFixture(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function codesFor(result) {
  return result.findings.map((finding) => finding.code);
}

function validPackageFixture(overrides = {}) {
  const files = {
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      bin: { demo: './bin/demo.mjs' },
      files: ['src', 'bin', 'README.md'],
    }, null, 2)}\n`,
    'src/index.mjs': "export { value } from './mod.mjs';\n",
    'src/mod.mjs': 'export const value = 1;\n',
    'bin/demo.mjs': "#!/usr/bin/env -S node --\nimport '../src/index.mjs';\n",
    'README.md': '# fixture\n',
  };
  for (const [rel, content] of Object.entries(overrides)) {
    if (content === null) delete files[rel];
    else files[rel] = content;
  }
  return files;
}

test('typecheck-gate passes on the repository and rejects unparsable modules', async () => {
  const ok = await runTypecheck({ root: REPO_ROOT });
  assert.equal(ok.ok, true, JSON.stringify(ok.findings));
  assert.ok(ok.summary.modules > 100);
  assert.deepEqual(ok.findings, []);

  await withFixture({ 'src/broken.mjs': 'export const = ;\n' }, async (root) => {
    const result = await runTypecheck({ root });
    assert.equal(result.ok, false);
    assert.deepEqual(codesFor(result), ['TYPECHECK_PARSE_FAILED']);
    assert.equal(result.findings[0].path, 'src/broken.mjs');
  });

  await withFixture({}, async (root) => {
    const result = await runTypecheck({ root });
    assert.equal(result.ok, false);
    assert.deepEqual(codesFor(result), ['TYPECHECK_NO_FILES']);
  });
});

test('lint-gate passes on the repository and reports hygiene findings', async () => {
  const ok = runLint({ root: REPO_ROOT });
  assert.equal(ok.ok, true, JSON.stringify(ok.findings));
  assert.ok(ok.summary.files > 100);
  assert.deepEqual(ok.findings, []);

  const fixture = {
    'src/bad.mjs': [
      'const trailing = 1; ',
      '\tconst tabbed = 2;',
      `${DEBUG_STATEMENT};`,
      '<<<<<<< HEAD',
      '',
    ].join('\r\n'),
    'src/conflict-comment.mjs': '/*\n<<<<<<< HEAD\n=======\n>>>>>>> main\n*/\n',
    'test/focused.test.mjs': `${FOCUSED_TEST}\n`,
    'test/focused-option.test.mjs': `${FOCUSED_OPTION_TEST}\n`,
    'test/focused-quoted.test.mjs': "test('z', { 'only': true }, () => {});\n",
    'test/focused-multiline.test.mjs': "test.only\n('x', () => {});\n",
    'examples/broken.json': '{ invalid\n',
  };
  await withFixture(fixture, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const codes = new Set(codesFor(result));
    for (const code of [
      'LINT_CRLF',
      'LINT_TAB_INDENT',
      'LINT_TRAILING_WHITESPACE',
      'LINT_CONFLICT_MARKER',
      'LINT_DEBUGGER',
      'LINT_FOCUSED_TEST',
      'LINT_JSON_INVALID',
    ]) {
      assert.ok(codes.has(code), `missing ${code}: ${JSON.stringify([...codes])}`);
    }
    assert.ok(result.findings.some((finding) => finding.path === 'src/conflict-comment.mjs' && finding.code === 'LINT_CONFLICT_MARKER'));
    assert.ok(result.findings.some((finding) => finding.path === 'test/focused.test.mjs' && finding.code === 'LINT_FOCUSED_TEST'));
    assert.ok(result.findings.some((finding) => finding.path === 'test/focused-option.test.mjs' && finding.code === 'LINT_FOCUSED_TEST'));
    assert.ok(result.findings.some((finding) => finding.path === 'test/focused-quoted.test.mjs' && finding.code === 'LINT_FOCUSED_TEST'));
    assert.ok(result.findings.some((finding) => finding.path === 'test/focused-multiline.test.mjs' && finding.code === 'LINT_FOCUSED_TEST'));
    assert.ok(result.findings.some((finding) => finding.path === 'examples/broken.json' && finding.code === 'LINT_JSON_INVALID'));
  });

  const cleanSamples = {
    'test/clean-literals.test.mjs': [
      `// ${DEBUG_STATEMENT} in a comment`,
      `const note = "${DEBUG_STATEMENT}";`,
      `const focused = "${FOCUSED_STRING}";`,
      'const expected = { only: true };',
      'const expectedQuoted = { "only": true };',
      '',
    ].join('\n'),
    'src/clean-regex.mjs': [
      "const quote = /'/;",
      'const label = "debugger";',
      'const re = /debugger/;',
      'const nested = `outer ${`debugger`} tail`;',
      '/* debugger in block */',
      'const ok = 1;',
      '',
    ].join('\n'),
  };
  await withFixture(cleanSamples, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate passes on the repository and resolves the ESM entry graph', async () => {
  const ok = runBuild({ root: REPO_ROOT });
  assert.equal(ok.ok, true, JSON.stringify(ok.findings));
  assert.ok(ok.summary.entrypoints >= 8);
  assert.ok(ok.summary.modules > 50);
  assert.deepEqual(ok.findings, []);

  await withFixture(validPackageFixture(), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.summary.entrypoints, 2);
    assert.equal(result.summary.modules, 3);
  });

  const literalAndSyntaxVariants = {
    'src/index.mjs': [
      `// migrated from './missing.mjs'`,
      `const note = "from './missing.mjs'";`,
      `export{value}from'./mod.mjs';`,
      `import './mod.mjs'; import('./mod.mjs');`,
      "const nested = `a ${`b from './missing.mjs'`} c`;",
      "const obj = { import: () => Promise.resolve() }; obj?.import('./missing.mjs');",
      "const name = 'mod'; const p = import('./' + name + '.mjs');",
      "const ok = true; const s = ''; if (ok) /from '.\\/missing.mjs'/.test(s); if (ok) {} /from '.\\/missing.mjs'/.test(s);",
      "export default /from '.\\/missing.mjs'/;",
      '',
    ].join('\n'),
  };
  await withFixture(validPackageFixture(literalAndSyntaxVariants), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.summary.modules, 3);
  });
});

test('build-gate fails closed on broken package wiring and imports', async () => {
  const cases = [
    ['BUILD_EXPORTS_INVALID', validPackageFixture({ 'src/index.mjs': null })],
    ['BUILD_EXPORTS_INVALID', validPackageFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': '../outside.mjs' },
        bin: { demo: './bin/demo.mjs' },
        files: ['src', 'bin'],
      })}\n`,
    })],
    ['BUILD_BIN_INVALID', validPackageFixture({ 'bin/demo.mjs': "import '../src/index.mjs';\n" })],
    ['BUILD_BIN_INVALID', validPackageFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        bin: { demo: '../outside.mjs' },
        files: ['src', 'bin'],
      })}\n`,
    })],
    ['BUILD_FILES_INVALID', validPackageFixture({ 'README.md': null })],
    ['BUILD_FILES_INVALID', validPackageFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        bin: { demo: './bin/demo.mjs' },
        files: ['src', '../outside'],
      })}\n`,
    })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "export * from './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "export * from './mod';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "export const p = import('./missing.mjs');\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "export const p = import(`./missing.mjs`);\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const a = 1; const x = a-- / 2;\nimport './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const ratio = {} / 2;\nimport './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({
      'src/index.mjs': "import './mod.mjs'; import './missing.mjs';\n",
    })],
    ['BUILD_IMPORT_OUTSIDE_ROOT', validPackageFixture({ 'src/index.mjs': "export * from '../../../outside.mjs';\n" })],
    ['BUILD_NO_ENTRYPOINTS', validPackageFixture({
      'package.json': `${JSON.stringify({ name: 'fixture', files: ['src'] })}\n`,
    })],
    ['BUILD_PACKAGE_INVALID', validPackageFixture({ 'package.json': '{ invalid\n' })],
  ];
  for (const [code, files] of cases) {
    await withFixture(files, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${code} should fail`);
      assert.ok(codesFor(result).includes(code), `${code} missing: ${JSON.stringify(codesFor(result))}`);
    });
  }
});

test('build-gate rejects symlink escapes for targets and imports', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-link-'));
  try {
    const root = path.join(base, 'repo');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    const outside = path.join(base, 'outside.mjs');
    fs.writeFileSync(outside, 'export const escaped = 1;\n');
    const packagePath = path.join(root, 'package.json');
    const basePackage = {
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      bin: { demo: './bin/demo.mjs' },
      files: ['src', 'bin'],
    };
    fs.writeFileSync(packagePath, JSON.stringify(basePackage));
    fs.writeFileSync(path.join(root, 'src', 'index.mjs'), "export * from './escape.mjs';\n");
    fs.writeFileSync(path.join(root, 'bin', 'demo.mjs'), "#!/usr/bin/env -S node --\nimport '../src/index.mjs';\n");
    try {
      fs.symlinkSync(outside, path.join(root, 'src', 'escape.mjs'));
    } catch {
      t.skip('symlink creation unsupported');
      return;
    }

    const importEscape = runBuild({ root });
    assert.equal(importEscape.ok, false);
    assert.ok(
      importEscape.findings.some((finding) => finding.path === 'src/index.mjs' && finding.code === 'BUILD_IMPORT_OUTSIDE_ROOT'),
      JSON.stringify(importEscape.findings),
    );

    fs.writeFileSync(packagePath, JSON.stringify({ ...basePackage, exports: { '.': './src/escape.mjs' } }));
    const targetEscape = runBuild({ root });
    assert.equal(targetEscape.ok, false);
    assert.ok(
      targetEscape.findings.some((finding) => finding.path === 'src/escape.mjs' && finding.code === 'BUILD_EXPORTS_INVALID'),
      JSON.stringify(targetEscape.findings),
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
