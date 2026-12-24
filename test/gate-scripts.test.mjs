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
  const missing = await runTypecheck({
    root: path.join(os.tmpdir(), 'agent-lark-ui-typecheck-missing-root-does-not-exist'),
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(codesFor(missing), ['TYPECHECK_NO_FILES']);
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
      "const cacheKey = cache.only('key');",
      'const schemaMatch = schema.test(value, { only: true });',
      '',
    ].join('\n'),
    'src/clean-regex.mjs': [
      "const quote = /'/;",
      'const label = "debugger";',
      'const re = /debugger/;',
      'const arrow = (s) => /debugger/.test(s);',
      'const tagged = tag`${/debugger/.test(x)}`;',
      'const spread = [.../debugger/.exec(s) ?? []];',
      'const quotient = 10 / /debugger/.test(s);',
      'const nested = `outer ${`debugger`} tail`;',
      '/* debugger in block */',
      'const ok = 1;',
      '',
    ].join('\n'),
    'src/clean-identifiers.mjs': [
      'class A { debugger() {} }',
      'class B { #debugger = 1; }',
      'const o = { debugger() {} };',
      'const x = 1;',
      'export { x as debugger };',
      "import { debugger as d } from './mod.mjs';",
      'export default d;',
      '',
    ].join('\n'),
    'src/clean-context.mjs': [
      'const of = 10;',
      'const half = of / 2;',
      "while (false) { break",
      "/half/.test('x'); }",
      "export * from './mod.mjs'",
      "/debugger/.test('x');",
      'const exportedValue = 1; export { exportedValue }',
      "/debugger/.test('y');",
      'function mixin(a, b) { return a + b; }',
      'class Base {}',
      'class Derived extends mixin(Base, Number) { debugger; debugger() {} }',
      'switch (half) { case 1: { const prop = { only: true }; break; } default: break; }',
      'outer: { const prop = { only: true }; break outer; }',
      'if (half) innerLabel: { const prop = { only: true }; break innerLabel; }',
      '',
    ].join('\n'),
  };
  await withFixture(cleanSamples, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({}, async (root) => {
    const empty = runLint({ root });
    assert.equal(empty.ok, false);
    assert.deepEqual(codesFor(empty), ['LINT_NO_FILES']);
  });
  const missing = runLint({ root: path.join(os.tmpdir(), 'agent-lark-ui-gate-missing-root-does-not-exist') });
  assert.equal(missing.ok, false);
  assert.deepEqual(codesFor(missing), ['LINT_NO_FILES']);
});

test('lint-gate detects focused tests and statements across lexer contexts', async () => {
  const focusedFixtures = {
    'test/computed.test.mjs': "test['only']('x', () => {});\n",
    'test/computed-option.test.mjs': "test('x', { ['only']: true }, () => {});\n",
    'test/grouped-option.test.mjs': "test('x', ({ only: true }), () => {});\n",
    'test/double-grouped-option.test.mjs': "test('x', (({ only: true })), () => {});\n",
    'test/property-division.test.mjs': 'const x = o.default / 2;\ntest.only(\'x\', () => {});\n',
    'test/catch-division.test.mjs': 'const y = p.catch(e) / 2;\ntest.only(\'y\', () => {});\n',
    'test/optional-only-call.test.mjs': "test.only?.('x', () => {});\n",
    'test/optional-computed-only-call.test.mjs': "test['only']?.('x', () => {});\n",
    'test/optional-computed-member.test.mjs': "test?.['only']('x', () => {});\n",
    'test/optional-member.test.mjs': "test?.only('x', () => {});\n",
    'test/optional-call-option.test.mjs': "test?.('x', { only: true }, () => {});\n",
    'test/grouped-computed-option.test.mjs': "test('x', { [('only')]: true }, () => {});\n",
    'test/grouped-computed-property.test.mjs': "test[('only')]('x', () => {});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const privateClean = {
    'test/private-context.test.mjs': [
      'class PrivateSuite {',
      "  #test = { only(v) { return v; } };",
      '  run() { return this.#test.only(1); }',
      '}',
      'export { PrivateSuite };',
      '',
    ].join('\n'),
  };
  await withFixture(privateClean, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const debuggerFixtures = {
    'src/real-statement.mjs': 'const a = 1;\ndebugger;\n',
    'src/method-statement.mjs': 'class A { m() { debugger; } }\n',
    'src/static-block.mjs': 'class A { static { debugger; } }\n',
    'src/exported-function.mjs': 'export function f() { debugger; }\n',
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(debuggerFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_DEBUGGER'),
        `missing LINT_DEBUGGER for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });
});

test('lint-gate handles R5 namespace/grouped focused tests and lexer edge cases', async () => {
  const dbg = DEBUG_STATEMENT;
  const focusedFixtures = {
    'test/namespace.test.mjs': 'import * as nt from "node:test";\nnt.test.only("x", () => {});\n',
    'test/grouped.test.mjs': '(test).only("x", () => {});\n',
    'test/nested-grouped.test.mjs': '((describe)).only("x", () => {});\n',
    'test/namespace-grouped.test.mjs': 'import * as nt from "node:test";\n(nt.test).only("x", () => {});\n',
    'test/unicode-only.test.mjs': 'test.\\u006fnly("x", () => {});\n',
    'test/unicode-name.test.mjs': 't\\u0065st.only("x", () => {});\n',
    'test/grouped-unicode.test.mjs': '(t\\u0065st).\\u006fnly("x", () => {});\n',
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFocus = {
    'test/custom-options.test.mjs': 'schema.test("x", { only: true }, () => {});\n',
    'test/grouped-property-options.test.mjs': '(schema.test)("x", { only: true }, () => {});\n',
    'test/call-result-member.test.mjs': 'foo(test).only("x", () => {});\n',
  };
  await withFixture(cleanFocus, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const debuggerFixtures = {
    'src/property-default-mjs.mjs': `const x = a ? b ? obj.default : c : {v:1} / 2; ${dbg};\n`,
    'src/mixin-class-key.mjs': `const C = class extends mixin({ class: 1 }) {} / 2; ${dbg};\n`,
    'src/class-heritage-brace.mjs': `const C = class extends class {} {} / 2; ${dbg};\n`,
    'src/debugger-paren.mjs': `${dbg}\n(foo());\n`,
    'src/debugger-paren-block.mjs': `{\n${dbg}\n(foo());\n}\n`,
    'src/case-nullish-debugger.mjs': `switch (x) {\n  case a ?? b: {\n    ${dbg};\n  }\n}\n`,
    'src/asi-block-debugger.mjs': `foo()\n{\n  ${dbg};\n}\n`,
    'src/for-of-debugger.mjs': `for (obj.prop of xs) { ${dbg}; }\n`,
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(debuggerFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_DEBUGGER'),
        `missing LINT_DEBUGGER for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanContexts = {
    'src/clean-extends-class.mjs': `class A extends (class {}) {}\n/${dbg}/.test("x");\n`,
    'src/clean-extends-regex.mjs': `class A extends /${dbg}/.constructor {}\n`,
    'src/clean-class-field.mjs': 'class A extends class {} { debugger }\nclass B extends function() {} { debugger }\n',
    'src/clean-property-default.mjs': `const x = a ? b ? obj.default : c : {v:1} / 2;\n/${dbg}/.test(x);\n`,
    'src/clean-case-nullish.mjs': `switch (x) {\n  case a ?? b: {\n    work();\n  }\n  /${dbg}/.test("x");\n}\n`,
    'src/clean-case-optional.mjs': `switch (x) {\n  case a?.b: {\n    work();\n  }\n  /${dbg}/.test("x");\n}\n`,
    'src/clean-asi-call.mjs': `foo()\n{\n  bar();\n}\n/${dbg}/.test("x");\n`,
    'src/clean-asi-const.mjs': `const x = 1\n{\n  bar();\n}\n/${dbg}/.test("x");\n`,
    'src/clean-asi-array.mjs': `const x = []\n{\n  bar();\n}\n/${dbg}/.test("x");\n`,
    'src/clean-for-of-regex.mjs': `for (obj.prop of /${dbg}/.test(x) ? [] : []) {}\n`,
  };
  await withFixture(cleanContexts, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R6 boundaries, decimal ternary, arrow blocks and grouped focused forms', async () => {
  const dbg = DEBUG_STATEMENT;
  const groupedFocus = {
    'test/grouped-member.test.mjs': "(test.only)('x', () => {});\n",
    'test/double-grouped-member.test.mjs': "((test.only))('x', () => {});\n",
    'test/grouped-computed-member.test.mjs': "(test['only'])('x', () => {});\n",
    'test/grouped-namespace-member.test.mjs': "import * as nt from 'node:test';\n(nt.test.only)('x', () => {});\n",
    'test/grouped-optional-member.test.mjs': "(test?.only)('x', () => {});\n",
    'test/comma-member.test.mjs': "(0, test.only)('x', () => {});\n",
    'test/comma-computed-member.test.mjs': "(0, test['only'])('x', () => {});\n",
    'test/nested-comma-member.test.mjs': "((0, test.only))('x', () => {});\n",
    'test/comma-direct-option.test.mjs': "(0, test)('x', { only: true }, () => {});\n",
  };
  await withFixture(groupedFocus, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(groupedFocus)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFocus = {
    'test/call-result-only.test.mjs': "foo(test.only)('x');\n",
    'test/comma-trailing.test.mjs': "(test.only, other)('x');\n",
    'test/comma-property-options.test.mjs': "(0, schema.test)(value, { only: true });\n",
    'test/bare-grouped-only.test.mjs': '(test.only);\n',
  };
  await withFixture(cleanFocus, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const debuggerFixtures = {
    'src/arrow-block-debugger.mjs': `const f = () => { ${dbg}; };\n`,
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((finding) => finding.path === 'src/arrow-block-debugger.mjs' && finding.code === 'LINT_DEBUGGER'));
  });

  const cleanContexts = {
    'src/clean-extends-newline.mjs': `class A extends\nclass {} { ${dbg}() {} }\n`,
    'src/clean-arrow-block-regex.mjs': `const f = () => {}\n/${dbg};/.test(x);\n`,
    'src/clean-decimal-ternary.mjs': `switch (v) { case c?.5:{ ${dbg}() {} }: break; }\n`,
  };
  await withFixture(cleanContexts, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R5 class-heritage, for-of and from-identifier contexts', async () => {
  const cleanVariants = {
    'src/index.mjs': [
      'class CleanHeritageA extends (class {}) {}',
      "class CleanHeritageB extends /from '.\\/missing.mjs'/.constructor {}",
      "for (obj.prop of /from '.\\/missing.mjs'/.exec(s) || []) {}",
      'export function f(from) {',
      '  return from',
      '  "./missing.mjs";',
      '}',
      'const mixinClass = class extends mixin({ class: 1 }) {} / 2;',
      'const classExpr = class extends class {} {} / 2;',
      "export const ok = /from '.\\/missing.mjs'/.test('x');",
      '',
    ].join('\n'),
  };
  await withFixture(validPackageFixture(cleanVariants), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const brokenVariants = [
    ['property-default', 'const x = a ? b ? obj.default : c : {v:1} / 2; import("./missing.mjs");\nexport { x };\n'],
    ['mixin-class-key', 'const C = class extends mixin({ class: 1 }) {} / 2; import("./missing.mjs");\nexport { C };\n'],
    ['class-expr-heritage', 'const C = class extends class {} {} / 2; import("./missing.mjs");\nexport { C };\n'],
  ];
  for (const [name, source] of brokenVariants) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(
        codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'),
        `${name} missing BUILD_IMPORT_UNRESOLVED: ${JSON.stringify(codesFor(result))}`,
      );
    });
  }
});

test('build-gate handles R6 export names, continuation keywords, decimal ternary and arrow blocks', async () => {
  const stringNameImports = validPackageFixture({
    'src/index.mjs': [
      'export { x as "y" } from "./missing1.mjs";',
      'import { "a-b" as ab } from "./missing2.mjs";',
      'export * as "ns" from "./missing3.mjs";',
      'export { "a-b" } from "./missing4.mjs";',
      '',
    ].join('\n'),
  });
  await withFixture(stringNameImports, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(codesFor(result)));
  });

  const cleanStringNameImports = validPackageFixture({
    'src/mod.mjs': 'export const mod = 1;\n',
    'src/index.mjs': [
      'import { "a-b" as ab } from "./mod.mjs";',
      "export const ok = /from '.\\/missing.mjs'/.test('x');",
      'export { ab };',
      '',
    ].join('\n'),
  });
  await withFixture(cleanStringNameImports, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const brokenVariants = [
    ['typeof-newline', "const f = typeof\nfunction() {} / 2; import('./missing.mjs');\nexport { f };\n"],
    ['void-newline', "const f = void\nfunction() {} / 2; import('./missing.mjs');\nexport { f };\n"],
    ['new-newline', "const f = new\nfunction() {} / 2; import('./missing.mjs');\nexport { f };\n"],
    ['await-newline', "const f = await\nfunction() {} / 2; import('./missing.mjs');\nexport { f };\n"],
    ['extends-newline', "const C = class A extends\nclass {} {} / 2; import('./missing.mjs');\nexport { C };\n"],
    ['async-same-line', "const x = async function() {} / 2; import('./missing.mjs');\nexport { x };\n"],
    ['decimal-ternary', "switch (v) { case c?.5:{a:1} / 2: break; import('./missing.mjs'); }\n"],
  ];
  for (const [name, source] of brokenVariants) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(
        codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'),
        `${name} missing BUILD_IMPORT_UNRESOLVED: ${JSON.stringify(codesFor(result))}`,
      );
    });
  }

  const cleanVariants = [
    ['async-newline', "const x = async\nfunction f() {}\n/import('\\.\\/missing.mjs')/.test(x);\nexport { f };\n"],
    ['arrow-block-regex', "const f = () => {}\n/import('\\.\\/missing.mjs')/.test(x);\nexport { f };\n"],
    ['export-default-from', "const from = 1;\nexport default from\n'./missing.mjs';\n"],
  ];
  for (const [name, source] of cleanVariants) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name} should pass: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R7 module continuation, class members and grouped focused callees', async () => {
  const dbg = DEBUG_STATEMENT;
  const focusedFixtures = {
    'test/namespace-options.test.mjs': "import * as nt from 'node:test';\nnt.test('x', { only: true }, () => {});\n",
    'test/named-namespace-options.test.mjs': "import def, * as nt from 'node:test';\nnt.test('x', { only: true }, () => {});\nexport { def };\n",
    'test/context-options.test.mjs': "test('parent', async (t) => {\n  t.test('sub', { only: true }, () => {});\n});\n",
    'test/if-grouped-member.test.mjs': "if (cond) (test.only)('x', () => {});\n",
    'test/or-grouped-member.test.mjs': "(test.only || other)('x', () => {});\n",
    'test/ternary-grouped-member.test.mjs': "(cond ? test.only : other)('x', () => {});\n",
    'test/ternary-alternate-member.test.mjs': "(cond ? other : test.only)('x', () => {});\n",
    'test/member-call.test.mjs': "test.only.call(null, 'x', () => {});\n",
    'test/computed-member-apply.test.mjs': "test['only'].apply(null, ['x', () => {}]);\n",
    'test/optional-grouped-member.test.mjs': "if (cond) (test?.only)('x', () => {});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const debuggerFixtures = {
    'src/class-field-before-method.mjs': `class A {\n  class\n  m() {\n    ${dbg};\n  }\n}\n`,
    'src/normal-class-method.mjs': `class A {\n  m() {\n    ${dbg};\n  }\n}\n`,
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(debuggerFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_DEBUGGER'),
        `missing LINT_DEBUGGER for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'src/of-esm-continuation.mjs': `const of = 1;\nconst x = of\nfunction f() {}\n/${dbg}/.test(x);\n`,
    'src/await-cjs-continuation.cjs': `const await = 1;\nconst x = await\nfunction f() {}\n/${dbg}/.test(x);\n`,
    'src/class-field-no-debugger.mjs': 'class A {\n  class\n  m() {}\n}\n',
    'test/namespace-no-options.test.mjs': "import * as nt from 'node:test';\nnt.test('y', () => {});\n",
    'test/non-test-namespace.test.mjs': "import * as nt from './helper.mjs';\nnt.test('x', { only: true });\n",
    'test/context-no-options.test.mjs': "test('parent', async (t) => {\n  t.test('other', () => {});\n});\n",
    'test/custom-schema-options.test.mjs': "schema.test('x', { only: true }, () => {});\n",
    'test/custom-t-options.test.mjs': "const t = { test() {} };\nt.test('x', { only: true });\n",
    'test/comma-trailing-grouped.test.mjs': "(test.only, other)('x', () => {});\n",
    'test/ternary-callee-control.test.mjs': "(test.only ? a : b)('x', () => {});\n",
    'test/and-callee-control.test.mjs': "(test.only && other)('x', () => {});\n",
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R7 module mode and strict from-clause grammar', async () => {
  const brokenVariants = [
    ['newline-export-from', "const x = 1;\nexport { x }\nfrom\n'./missing.mjs';\n"],
    ['class-field-method-import', "class A {\n  class\n  m() {\n    import('./missing.mjs');\n  }\n}\nexport { A };\n"],
  ];
  for (const [name, source] of brokenVariants) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(
        codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'),
        `${name} missing BUILD_IMPORT_UNRESOLVED: ${JSON.stringify(codesFor(result))}`,
      );
    });
  }

  const cleanVariants = [
    [
      'of-esm-continuation',
      "const of = 1;\nconst x = of\nfunction f() {}\n/import('\\.\\/missing.mjs')/.test(x);\nexport { f, x };\n",
    ],
    ['label-from', "const x = 1;\nexport { x }\nlabel\nfrom\n'./missing.mjs';\n"],
    ['as-string-from', "export let as\nas\n'./missing.mjs'\nfrom\n'./missing.mjs';\n"],
  ];
  for (const [name, source] of cleanVariants) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name} should pass: ${JSON.stringify(result.findings)}`);
    });
  }

  const cjsContinuation = validPackageFixture({
    'src/index.mjs': "import './entry.cjs';\nexport const ok = 1;\n",
    'src/entry.cjs': "const await = 1;\nconst x = await\nfunction f() {}\n/import('\\.\\/missing.mjs')/.test(x);\n",
  });
  await withFixture(cjsContinuation, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R8 scoped contexts, imports, nested grouping and hashbang', async () => {
  const dbg = DEBUG_STATEMENT;
  const focusedFixtures = {
    'test/async-single-param.test.mjs': "test('parent', async t => {\n  t.test('child', { only: true }, () => {});\n});\n",
    'test/sync-single-param.test.mjs': "test('parent', t => {\n  t.test('child', { only: true }, () => {});\n});\n",
    'test/function-callback.test.mjs': "test('parent', function (t) {\n  t.test('child', { only: true }, () => {});\n});\n",
    'test/concise-context.test.mjs': "test('parent', (t) => t.test('child', { only: true }, () => {}));\n",
    'test/alias-import.test.mjs': "import { test as t } from 'node:test';\nt.only('x', () => {});\nt('y', { only: true });\n",
    'test/alias-describe.test.mjs': "import { describe as d } from 'node:test';\nd.only('x', () => {});\n",
    'test/computed-namespace.test.mjs': "import * as nt from 'node:test';\nnt['test']('x', { only: true });\n(nt).test('y', { only: true });\n(nt)['test']('z', { only: true });\nnt['test'].only('w', () => {});\n",
    'test/context-computed.test.mjs': "test('p', (t) => {\n  t['test']('c', { only: true });\n  (t).test('d', { only: true });\n  t.test.only('e', () => {});\n});\n",
    'test/nested-ternary-member.test.mjs': "(cond ? (test.only) : other)('x', () => {});\n",
    'test/nested-alternate-member.test.mjs': "(cond ? other : (test.only))('x', () => {});\n",
    'test/nested-or-member.test.mjs': "((test.only) || other)('x', () => {});\n",
    'test/string-alias.test.mjs': "import { 'test' as t } from 'node:test';\nt('x', { only: true });\n",
    'test/for-loop-shadow-outer.test.mjs': "test('p', (t) => {\n  t.test('flagged', { only: true });\n  for (const t of items) {}\n});\n",
    'test/namespace-for-loop-outer.test.mjs': "import * as nt from 'node:test';\nfunction f(items) {\n  for (const nt of items) {}\n  return nt.test('x', { only: true });\n}\nexport { f };\n",
    'test/class-heritage-context.test.mjs': "test('p', (t) => {\n  class C extends mixin(t) { m() { return t.test('x', { only: true }); } }\n  return C;\n});\n",
    'test/block-grouped-member.test.mjs': "if (x) {} (test.only)('x', () => {});\n",
    'test/function-grouped-member.test.mjs': "function f() {} (test.only)('x');\n",
    'test/class-grouped-member.test.mjs': "class A {} (test.only)('x');\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'test/unrelated-helper.test.mjs': "test('p', (t) => t.test('c', () => {}));\nfunction helper(t) { return t.test('x', { only: true }); }\n",
    'test/unrelated-const.test.mjs': "test('p', (t) => t.test('c', () => {}));\nconst t = schema; t.test('x', { only: true });\n",
    'test/non-node-alias.test.mjs': "import { test as t } from './helper.mjs';\nt('y', { only: true });\n",
    'test/custom-computed.test.mjs': "schema['test']('x', { only: true });\n",
    'test/nested-helper-shadow.test.mjs': "test('p', (t) => {\n  function helper(t) { return t.test('x', { only: true }); }\n  const other = (t) => t.test('y', { only: true });\n  return [helper, other];\n});\n",
    'test/block-const-shadow.test.mjs': "test('p', (t) => {\n  {\n    const t = schema;\n    t.test('x', { only: true });\n  }\n});\n",
    'test/namespace-param-shadow.test.mjs': "import * as nt from 'node:test';\nfunction helper(nt) { return nt.test('x', { only: true }); }\nexport { helper };\n",
    'test/method-param-shadow.test.mjs': "test('p', (t) => {\n  const o = { m(t) { return t.test('x', { only: true }); } };\n  class C { m(t) { return t.test('y', { only: true }); } }\n  const k = 'm';\n  const c = { [k](t) { return t.test('z', { only: true }); } };\n  return [o, C, c];\n});\n",
    'test/for-loop-body-shadow.test.mjs': "test('p', (t) => {\n  for (const t of items) t.test('x', { only: true });\n});\n",
    'test/function-expression-name-shadow.test.mjs': "test('p', (t) => {\n  const h = function t(u) { return t.test('x', { only: true }); };\n  return h;\n});\n",
    'test/namespace-no-options.test.mjs': "import * as nt from 'node:test';\nnt['test']('x', () => {});\n",
    'test/nested-no-invocation.test.mjs': "(cond ? (test.only) : other);\n",
    'test/nested-and-member.test.mjs': "((test.only) && other);\n",
    'test/nested-comma-arg.test.mjs': "foo((test.only))('x');\n",
    'test/of-call-arg.test.mjs': "const of = (x) => () => {};\nof(test)('x', { only: true });\n",
    'test/obj-of-arg.test.mjs': "obj.of(test.only)('x', () => {});\n",
    'test/optional-call-arg.test.mjs': "fn?.(test.only)('x', () => {});\n",
    'test/class-expression-call-arg.test.mjs': "const C = class {} (test.only)('x');\n",
    'src/hashbang-debugger-text.mjs': `#!/usr/bin/env -S node --title=${dbg}\nconst x = 1;\n`,
    'src/cjs-await-top-level.mjs': `const await = 1;\nconst x = await\nfunction f() {}\n/${dbg}/.test(x);\n`,
    'src/class-field-no-debugger.mjs': 'class A {\n  class\n  m() {}\n}\n',
    'src/cjs-for-of-await.mjs': `for (const await of /${dbg}/.test(s) ? [] : []) {}\n`,
  };
  cleanFixtures['src/cjs-await-top-level.cjs'] = cleanFixtures['src/cjs-await-top-level.mjs'];
  delete cleanFixtures['src/cjs-await-top-level.mjs'];
  cleanFixtures['src/cjs-for-of-await.cjs'] = cleanFixtures['src/cjs-for-of-await.mjs'];
  delete cleanFixtures['src/cjs-for-of-await.mjs'];
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const debuggerFixtures = {
    'src/cjs-await-division.cjs': `const await = 10;\nconst x = await / 2; ${dbg};\n`,
    'src/cjs-yield-division.cjs': `const yield = 10;\nconst x = yield / 2; ${dbg};\n`,
    'src/cjs-await-block.cjs': `const await = 1;\nconst x = await\n{ ${dbg}; }\n/${dbg}/.test('x');\n`,
    'src/class-extends-member.mjs': `class A {\n  class\n  extends() {\n    ${dbg};\n  }\n}\n`,
    'src/class-get-extends-member.mjs': `class A {\n  class\n  get extends() {\n    ${dbg};\n  }\n}\n`,
    'src/class-static-extends-member.mjs': `class A {\n  class\n  static extends() {\n    ${dbg};\n  }\n}\n`,
    'src/class-extends-field-method.mjs': `class A {\n  class\n  extends\n  m() {\n    ${dbg};\n  }\n}\n`,
    'src/object-heritage-expression.mjs': `const C = class extends {} {} / 2; ${dbg};\n`,
    'src/hashbang-real-debugger.mjs': `#!/usr/bin/env node\n${dbg};\n`,
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(debuggerFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_DEBUGGER'),
        `missing LINT_DEBUGGER for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });
});

test('build-gate handles R8 script await/yield, heritage, Annex B, octal escapes and hashbang', async () => {
  const dbg = DEBUG_STATEMENT;
  const brokenSources = [
    ['cjs-await-division', "src/entry.cjs", "const await = 10;\nconst x = await / 2; import('./missing.mjs');\n"],
    ['cjs-yield-division', "src/entry.cjs", "const yield = 10;\nconst x = yield / 2; import('./missing.mjs');\n"],
    ['cjs-async-await-newline', "src/index.mjs", "async function f() {\n  await\n  function () {} / 2;\n  import('./missing.mjs');\n}\nexport { f };\n"],
    ['cjs-async-arrow-await-newline', "src/index.mjs", "const f = async () => {\n  await\n  function () {} / 2;\n  import('./missing.mjs');\n};\nexport { f };\n"],
    ['cjs-async-method-await-newline', "src/index.mjs", "const o = { async m() {\n  await\n  function () {} / 2;\n  import('./missing.mjs');\n} };\nexport { o };\n"],
    ['object-heritage', "src/index.mjs", "const C = class extends {} {} / 2; import('./missing.mjs');\nexport { C };\n"],
    ['object-member-heritage', "src/index.mjs", "const C = class extends { a: 1 }.x {} / 2; import('./missing.mjs');\nexport { C };\n"],
    ['object-computed-heritage', "src/index.mjs", "const C = class extends {}[0] {} / 2; import('./missing.mjs');\nexport { C };\n"],
    ['octal-missing', "src/entry.cjs", "import('\\056/missing.mjs');\nexport const ok = 1;\n"],
    ['hashbang-import', "src/entry.cjs", "#!/usr/bin/env node\nimport('./missing.mjs');\nexport const ok = 1;\n"],
  ];
  for (const [name, rel, source] of brokenSources) {
    const overrides = { [rel]: source };
    if (rel === 'src/entry.cjs') overrides['src/index.mjs'] = "import './entry.cjs';\nexport const ok = 1;\n";
    await withFixture(validPackageFixture(overrides), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(
        codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'),
        `${name} missing BUILD_IMPORT_UNRESOLVED: ${JSON.stringify(codesFor(result))}`,
      );
    });
  }

  const outsideOctal = validPackageFixture({
    'src/index.mjs': "import './entry.cjs';\nexport const ok = 1;\n",
    'src/entry.cjs': "import('\\056\\056/\\056\\056/outside.mjs');\nexport const ok = 1;\n",
  });
  await withFixture(outsideOctal, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_OUTSIDE_ROOT'), JSON.stringify(codesFor(result)));
  });

  const cleanVariants = [
    ['cjs-await-block', "src/entry.cjs", `const await = 1;\nconst x = await\n{ ${dbg}; }\n/import('\\.\\/missing.mjs')/.test('x');\n`],
    ['cjs-for-of-await', "src/entry.cjs", `for (const await of /${dbg}/.test(s) ? [] : []) {}\n`],
    ['cjs-annexb-if', "src/entry.cjs", `if (x) function f() {}\n/import('\\.\\/missing.mjs')/.test('x');\n`],
    ['cjs-annexb-else', "src/entry.cjs", `if (x) foo(); else function f() {}\n/import('\\.\\/missing.mjs')/.test('x');\n`],
    ['class-declaration-heritage', "src/index.mjs", `class C extends {} {}\n/import('\\.\\/missing.mjs')/.test('x');\nexport { C };\n`],
    ['generator-yield-newline', "src/index.mjs", `function* g() {\n  yield\n  function f() {}\n  /import('\\.\\/missing.mjs')/.test('x');\n}\nexport { g };\n`],
    ['hashbang-debugger-text', "src/entry.cjs", `#!/usr/bin/env -S node --title=${dbg}\nconst x = 1;\n`],
    ['octal-resolved', "src/entry.cjs", "import('\\056/mod.mjs');\nexport const ok = 1;\n"],
  ];
  for (const [name, rel, source] of cleanVariants) {
    const overrides = { [rel]: source, 'src/mod.mjs': 'export const mod = 1;\n' };
    if (rel === 'src/entry.cjs') overrides['src/index.mjs'] = "import './entry.cjs';\nexport const ok = 1;\n";
    await withFixture(validPackageFixture(overrides), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name} should pass: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R9 nested scopes, canonical aliases, bracket call/apply and Unicode', async () => {
  const dbg = DEBUG_STATEMENT;
  const focusedFixtures = {
    'test/nested-inner-context.test.mjs': "test('parent', (t) => {\n  t.test('child', (t) => {\n    t.test('grandchild', { only: true }, () => {});\n  });\n});\n",
    'test/module-const-inner-context.test.mjs': "const t = 1;\ntest('parent', (t) => {\n  t.test('child', { only: true }, () => {});\n});\n",
    'test/canonical-it-options.test.mjs': "test.it('x', { only: true }, () => {});\n",
    'test/canonical-describe-options.test.mjs': "test.describe('s', { only: true }, () => {});\n",
    'test/canonical-it-context.test.mjs': "test.it('parent', (t) => { t.test('child', { only: true }); });\n",
    'test/canonical-test-options.test.mjs': "test.test('x', { only: true }, () => {});\n",
    'test/canonical-computed-it.test.mjs': "test['it']('x', { only: true }, () => {});\n",
    'test/bracket-call-only.test.mjs': "test.only[\"call\"](null, \"x\", () => {});\n",
    'test/bracket-apply-only.test.mjs': "test.only[\"apply\"](null, [\"x\", () => {}]);\n",
    'test/bracket-call-computed-only.test.mjs': "test[\"only\"][\"call\"](null, \"x\", () => {});\n",
    'test/context-bracket-call.test.mjs': "test('p', (t) => { t.test[\"only\"][\"call\"](null, \"x\", () => {}); });\n",
    'test/asi-call-block.test.mjs': "test('p', (t) => {\n  foo(t)\n  {\n    t.test('x', { only: true });\n  }\n});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'test/canonical-clean.test.mjs': "test.it('parent', (t) => { t.test('child', () => {}); });\n",
    'test/multiline-concise-arrow-shadow.test.mjs': "test('p', (t) => {\n  const f = (t) => cond\n    ? t.test('x', { only: true })\n    : null;\n  return f;\n});\n",
    'test/multiline-for-if-shadow.test.mjs': "test('p', (t) => {\n  for (const t of items)\n    if (cond)\n      t.test('x', { only: true });\n});\n",
    'test/declaration-function-shadow.test.mjs': "test('p', (t) => {\n  function t() {}\n  t.test('x', { only: true });\n});\n",
    'test/declaration-class-shadow.test.mjs': "test('p', (t) => {\n  {\n    class t {}\n    t.test('x', { only: true });\n  }\n});\n",
    'test/expression-class-name-shadow.test.mjs': "test('p', (t) => {\n  const h = class t { m() { return t.test('x', { only: true }); } };\n  return h;\n});\n",
    'test/generator-yield-newline-debugger-text.test.mjs': `function* g() {\n  yield\n  function f() {}\n  /${dbg}/.test('x');\n}\n`,
    'src/unicode-class-debugger-text.mjs': `class 类型 {}\n/${dbg}/.test('x');\n`,
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const debuggerFixtures = {
    'src/generator-yield-newline-real.mjs': `function* g() {\n  yield\n  function f() {}\n  ${dbg};\n}\n`,
    'test/original-context-after-for.test.mjs': `test('p', (t) => {\n  for (const t of items)\n    if (cond)\n      t.test('x', () => {});\n  t.test('y', { only: true });\n});\n`,
  };
  const expectedByRel = {
    'src/generator-yield-newline-real.mjs': 'LINT_DEBUGGER',
    'test/original-context-after-for.test.mjs': 'LINT_FOCUSED_TEST',
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(debuggerFixtures)) {
      const expectedCode = expectedByRel[rel];
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === expectedCode),
        `missing ${expectedCode} for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });
});

test('build-gate handles R9 yield newlines and Unicode identifiers', async () => {
  const broken = validPackageFixture({
    'src/index.mjs': "let 计数 = 0;\nconst x = 计数++ / 2; import('./missing.mjs');\nexport { x, 计数 };\n",
  });
  await withFixture(broken, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(codesFor(result)));
  });

  const clean = validPackageFixture({
    'src/index.mjs': `class 类型 {}\nfunction* g() {\n  yield\n  function f() {}\n  /import('\\\\.\\\\/missing.mjs')/.test('x');\n}\nexport { g, 类型 };\n`,
  });
  await withFixture(clean, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R10 shadow params, method variants, call receivers and aliases', async () => {
  const dbg = DEBUG_STATEMENT;
  const focusedFixtures = {
    'test/r10-var-private-method-leak.test.mjs': "test('p', (t) => { class C { #m() { var t = schema; } } t.test('x', { only: true }); return C; });\n",
    'test/r10-static-block-var-leak.test.mjs': "test('p', (t) => { class C { static { var t = schema; } } t.test('x', { only: true }); return C; });\n",
    'test/r10-multiline-const-continues.test.mjs': "test('p', (t) => {\n  const a = foo\n    + bar, u = schema;\n  t.test('x', { only: true });\n});\n",
    'test/r10-default-alias.test.mjs': "import { default as t } from 'node:test';\nt.only('x', () => {});\nt('y', { only: true }, () => {});\n",
    'test/r10-namespace-default.test.mjs': "import * as nt from 'node:test';\nnt.default.only('x', () => {});\nnt.default('y', { only: true }, () => {});\n",
    'test/r10-outer-context-multi-param.test.mjs': "test('p', (t) => {\n  function f(u) { return t.test('x', { only: true }); }\n  return f;\n});\n",
    'test/r10-named-fn-other-name.test.mjs': "test('p', (t) => {\n  const h = function h2(u = t.test('x', { only: true })) { return u; };\n  return h;\n});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'test/r10-multi-param-shadow.test.mjs': [
      "test('p', (t) => {",
      "  const f = (u, t) => t.test('x', { only: true });",
      "  function g(u, t) { return t.test('x', { only: true }); }",
      "  class C { m(u, t) { return t.test('x', { only: true }); } #n(u, t) { return t.test('x', { only: true }); } 'q'(u, t) { return t.test('x', { only: true }); } 0(u, t) { return t.test('x', { only: true }); } if(u, t) { return t.test('x', { only: true }); } }",
      "  return [f, g, C];",
      "});",
      '',
    ].join('\n'),
    'test/r10-static-block-local-shadow.test.mjs': "test('p', (t) => {\n  class C {\n    static { var t = schema; t.test('x', { only: true }); }\n  }\n  return C;\n});\n",
    'test/r10-call-result-receiver.test.mjs': [
      "import * as nt from 'node:test';",
      "foo(nt).test('x', { only: true }, () => {});",
      "foo(test).test('x', { only: true }, () => {});",
      "test('p', (t) => { foo(t).test('x', { only: true }, () => {}); });",
      '',
    ].join('\n'),
    'test/r10-unknown-receiver.test.mjs': [
      "schema.test.only('x', () => {});",
      "schema.it.only('x', () => {});",
      "schema.test('x', { only: true }, () => {});",
      '',
    ].join('\n'),
    'test/r10-alias-param-shadow.test.mjs': "import { test as t } from 'node:test';\nfunction helper(t) { t.only('x', () => {}); t('y', { only: true }, () => {}); }\nhelper(1);\n",
    'test/r10-canonical-local-shadow.test.mjs': "function helper() {\n  const test = custom;\n  test.only('x', () => {});\n  test('y', { only: true }, () => {});\n}\nhelper();\n",
    'test/r10-named-fn-default-shadow.test.mjs': "test('p', (t) => {\n  const h = function t(u = t.test('x', { only: true })) { return u; };\n  h.test = () => {};\n  h();\n});\n",
    'test/r10-multiline-const-shadow.test.mjs': "test('p', (t) => {\n  {\n    const a = foo\n      + bar, t = schema;\n    t.test('x', { only: true });\n  }\n});\n",
    'src/r10-export-star-debugger-clean.mjs': "export * as debugger from './mod.mjs';\n",
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const debuggerFixtures = {
    'src/r10-debugger-after-as-newline.mjs': `const as = 1;\nas\n${dbg};\n`,
    'src/r10-debugger-before-as-newline.mjs': `${dbg}\nas;\nconst as = 1;\n`,
  };
  await withFixture(debuggerFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(debuggerFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_DEBUGGER'),
        `missing LINT_DEBUGGER for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });
});

test('build-gate handles R10 private and control methods, new heritage and source-phase imports', async () => {
  const brokenCases = [
    "class A { async #m() { const x = await\nfunction() {} / 2; import('./missing.mjs'); } }\nexport { A };\n",
    "class A { async *#m() { const x = await\nfunction() {} / 2; import('./missing.mjs'); } }\nexport { A };\n",
    "class A { async if() { const x = await\nfunction() {} / 2; import('./missing.mjs'); } }\nexport { A };\n",
    "const C = class extends new function() {} {} / 2;\nimport('./missing.mjs');\nexport { C };\n",
    "const C = class extends new class {} {} / 2;\nimport('./missing.mjs');\nexport { C };\n",
    "import source x from './missing.mjs';\nexport { x };\n",
  ];
  for (const source of brokenCases) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `expected failure for ${JSON.stringify(source)}`);
      assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(codesFor(result)));
    });
  }

  const cleanSource = [
    'class A {',
    "  async #m() { const x = await /import('.\\/missing.mjs')/.test('x'); return x; }",
    "  async *#g() { const x = await /import('.\\/missing.mjs')/.test('x'); return x; }",
    "  *if() { const x = yield /import('.\\/missing.mjs')/.test('x'); return x; }",
    '}',
    'export { A };',
    '',
  ].join('\n');
  const clean = validPackageFixture({ 'src/index.mjs': cleanSource });
  await withFixture(clean, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  const sourcePhaseClean = validPackageFixture({
    'src/index.mjs': "import source x from './mod.mjs';\nexport { x };\n",
    'src/mod.mjs': 'export default 1;\n',
  });
  await withFixture(sourcePhaseClean, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R12 arrow ASI, call/apply focused calls, dynamic imports and labeled-break regexes', async () => {
  const focusedFixtures = {
    'test/r12-call-options.test.mjs': "test.call(null, 'x', { only: true }, () => {});\n",
    'test/r12-apply-options.test.mjs': "test.apply(null, ['x', { only: true }, () => {}]);\n",
    'test/r12-alias-call-options.test.mjs': "import t from 'node:test';\nt.call(null, 'x', { only: true }, () => {});\n",
    'test/r12-cjs-alias-apply-options.test.cjs': "const t = require('node:test');\nt.apply(null, ['x', { only: true }, () => {}]);\n",
    'test/r12-property-call-options.test.mjs': "import t from 'node:test';\nt.test.call(null, 'x', { only: true }, () => {});\n",
    'test/r12-bracket-call-options.test.mjs': "test['call'](null, 'x', { only: true }, () => {});\n",
    'test/r12-optional-call-options.test.mjs': "test.call?.(null, 'x', { only: true }, () => {});\n",
    'test/r12-call-context.test.mjs': "test.call(null, 'p', (t) => { t.test('x', { only: true }, () => {}); });\n",
    'test/r12-apply-context.test.mjs': "test.apply(null, ['p', (t) => { t.test('x', { only: true }, () => {}); }]);\n",
    'test/r12-only-call.test.mjs': "import { only } from 'node:test';\nonly.call(null, 'x', () => {});\n",
    'test/r12-dynamic-test.test.mjs': "const { test } = await import('node:test');\ntest('x', { only: true }, () => {});\n",
    'test/r12-dynamic-only.test.mjs': "const { only } = await import('node:test');\nonly('x', () => {});\n",
    'test/r12-dynamic-only-alias.test.mjs': "const { only: o } = await import('node:test');\no('x', () => {});\n",
    'test/r12-dynamic-test-alias.test.mjs': "const { test: t } = await import('node:test');\nt.test('x', { only: true }, () => {});\n",
    'test/r12-dynamic-namespace.test.mjs': "const nt = await import('node:test');\nnt.test.only('x', () => {});\n",
    'test/r12-dynamic-cjs.test.cjs': "async function f() {\n  const { test } = await import('node:test');\n  test('x', { only: true }, () => {});\n}\nf();\n",
    'test/r12-dynamic-default-alias.test.mjs': "const { default: t } = await import('node:test');\nt('x', { only: true }, () => {});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'test/r12-async-arrow-asi-await.test.cjs': "async function f() {\n  const cb = () => 1\n  await /debugger/.test('x')\n}\nf();\n",
    'test/r12-multiline-call-async-arrow.test.cjs': "async function f() {\n  const cb = async () => foo(\n    bar\n  ) + await /debugger/.test('x')\n  return cb\n}\nf();\n",
    'test/r12-uninvoked-call-reference.test.mjs': "const c = test.call;\nc(null, 'x', { only: true });\n",
    'test/r12-call-false-options.test.mjs': "test.call(null, 'x', { only: false }, () => {});\n",
    'test/r12-apply-false-options.test.mjs': "test.apply(null, ['x', { only: false }, () => {}]);\n",
    'test/r12-method-only-call-chain.test.mjs': "const o = { only() { return 1; } };\no.call(null);\n",
    'test/r12-dynamic-non-test-shadow.test.mjs': "const { test } = await import('./helper.mjs');\ntest.only('x', () => {});\n",
    'test/r12-labeled-break-regex.test.mjs': "outer: while (condition) {\n  break outer\n  /debugger/.test('x');\n}\n",
    'test/r12-labeled-continue-regex.test.mjs': "outer: while (condition) {\n  continue outer\n  /debugger/.test('x');\n}\n",
    'test/r12-labeled-break-regex.test.cjs': "outer: while (condition) {\n  break outer\n  /debugger/.test('x');\n}\n",
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R12 arrow ASI boundaries and labeled-break regexes', async () => {
  const brokenCases = [
    ['cjs-division-after-arrow-asi', "src/entry.cjs",
      "const await = 8\nconst f = async () => 1\nconst x = await / import('./missing.mjs') / 2\n"],
  ];
  for (const [name, rel, source] of brokenCases) {
    const overrides = {
      'src/index.mjs': "import './entry.cjs';\nexport const ok = 1;\n",
      'src/entry.cjs': source,
    };
    await withFixture(validPackageFixture(overrides), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(codesFor(result)));
    });
  }

  const cleanSource = "outer: while (false) {\n  break outer\n  /import('\\.\\/missing.mjs')/.test('x');\n}\n";
  const clean = validPackageFixture({
    'src/index.mjs': "import './entry.cjs';\nexport const ok = 1;\n",
    'src/entry.cjs': cleanSource,
  });
  await withFixture(clean, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R11 alias receivers, only exports, CJS requires and callback forms', async () => {
  const focusedFixtures = {
    'test/r11-alias-describe-only.test.mjs': "import t from 'node:test';\nt.describe.only('x', () => {});\n",
    'test/r11-alias-test-option.test.mjs': "import t from 'node:test';\nt.test('x', { only: true }, () => {});\n",
    'test/r11-named-only.test.mjs': "import { only } from 'node:test';\nonly('x', () => {});\n",
    'test/r11-namespace-only.test.mjs': "import * as nt from 'node:test';\nnt.only('x', () => {});\n",
    'test/r11-namespace-bracket-only.test.mjs': "import * as nt from 'node:test';\nnt['only']('x', () => {});\n",
    'test/r11-named-only-alias.test.mjs': "import { only as o } from 'node:test';\no('x', () => {});\n",
    'test/r11-cjs-require.test.cjs': "const test = require('node:test');\ntest.only('x', () => {});\n",
    'test/r11-cjs-require-destructure.test.cjs': "const { test: t } = require('node:test');\nt.only('x', () => {});\n",
    'test/r11-paren-arrow-callback.test.mjs': "test('p', ((t) => { t.test('c', { only: true }, () => {}); }));\n",
    'test/r11-paren-function-callback.test.mjs': "test('p', (function (t) { t.test('c', { only: true }, () => {}); }));\n",
    'test/r11-arrow-asi-block.test.mjs': "test('p', (t) => {\n  const f = (t) => t\n  { t.test('c', { only: true }, () => {}); }\n  return f;\n});\n",
    'test/r11-loop-asi-block.test.mjs': "test('p', (t) => {\n  for (const t of items) t\n  { t.test('c', { only: true }, () => {}); }\n});\n",
    'test/r11-var-param-redeclare.test.mjs': "test('p', (t) => {\n  var t;\n  t.test('x', { only: true });\n});\n",
    'test/r11-cjs-await-ident.test.cjs': "const await = 0;\ntest('p', (t) => {\n  const f = (t) => await\n  t.test('x', { only: true });\n});\n",
    'test/r11-cjs-yield-ident.test.cjs': "const yield = 0;\ntest('p', (t) => {\n  const f = (t) => yield\n  t.test('x', { only: true });\n});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'src/r11-cjs-async-arrow-regex.cjs': 'const f = async () => await /debugger/;\n',
    'test/r11-non-test-import-shadow.test.mjs': "import { test } from './helper.mjs';\ntest.only('x', () => {});\n",
    'test/r11-default-import-shadow.test.mjs': "import test from './helper.mjs';\ntest('x', { only: true }, () => {});\n",
    'test/r11-param-default-shadow.test.mjs': "test('p', (t) => {\n  function helper(t, u = t.test('x', { only: true })) { return u; }\n  return helper;\n});\n",
    'test/r11-arrow-param-default-shadow.test.mjs': "test('p', (t) => {\n  const helper = (t, u = t.test('x', { only: true })) => u;\n  return helper;\n});\n",
    'test/r11-string-key-binding.test.mjs': "test('p', (t) => {\n  {\n    const { \"a\": [t] } = value;\n    t.test('x', { only: true });\n  }\n});\n",
    'test/r11-numeric-key-binding.test.mjs': "test('p', (t) => {\n  {\n    const { 0: [t] } = value;\n    t.test('x', { only: true });\n  }\n});\n",
    'test/r11-continuation-arrow.test.mjs': "test('p', (t) => {\n  for (const t of items) cb = x =>\n    t.test('x', { only: true });\n});\n",
    'test/r11-continuation-not.test.mjs': "test('p', (t) => {\n  for (const t of items) cb = !\n    t.test('x', { only: true });\n});\n",
    'test/r11-continuation-bitnot.test.mjs': "test('p', (t) => {\n  for (const t of items) cb = ~\n    t.test('x', { only: true });\n});\n",
    'test/r11-using-shadow.test.mjs': "test('p', (t) => {\n  {\n    using t = resource;\n    t.test('x', { only: true });\n  }\n});\n",
    'test/r11-await-using-shadow.test.mjs': "test('p', async (t) => {\n  {\n    await using t = resource;\n    t.test('x', { only: true });\n  }\n});\n",
    'src/r11-cjs-html-open-comment.cjs': '<!-- debugger\nconst x = 1;\n',
    'src/r11-cjs-html-close-comment.cjs': 'const x = 1;\n--> debugger\n',
    'test/r11-method-only-definition.test.mjs': "const o = { only(v) { return v; } };\nclass C { only() {} }\nexport { o, C };\n",
    'test/r11-local-only-shadow.test.mjs': "const only = helper;\nonly('x', () => {});\n",
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R11 script async arrows and HTML comments', async () => {
  const cleanCases = [
    ['cjs-async-arrow-regex', "src/entry.cjs", 'const f = async () => await /export * from "x"/;\n'],
    ['cjs-html-open-comment', "src/entry.cjs", "<!-- import('./missing.mjs')\nconst ok = 1;\n"],
    ['cjs-html-close-comment', "src/entry.cjs", "const ok = 1;\n--> import('./missing.mjs')\n"],
  ];
  for (const [name, rel, source] of cleanCases) {
    const overrides = {
      'src/index.mjs': "import './entry.cjs';\nexport const ok = 1;\n",
      'src/entry.cjs': source,
    };
    await withFixture(validPackageFixture(overrides), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name} should pass: ${JSON.stringify(result.findings)}`);
    });
  }

  const brokenCases = [
    ['cjs-after-async-arrow-regex', "src/entry.cjs", 'const f = async () => await /debugger/;\nimport(\'./missing.mjs\');\n'],
    ['cjs-after-html-comment', "src/entry.cjs", "<!-- import('./missing.mjs')\nimport('./missing.mjs');\n"],
  ];
  for (const [name, rel, source] of brokenCases) {
    const overrides = {
      'src/index.mjs': "import './entry.cjs';\nexport const ok = 1;\n",
      'src/entry.cjs': source,
    };
    await withFixture(validPackageFixture(overrides), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(codesFor(result)));
    });
  }
});

test('typecheck-gate scans package-shipped examples, docs and skills directories', async () => {
  const files = {
    'examples/demo.mjs': 'export const = ;\n',
    'docs/demo.mjs': 'export const = ;\n',
    'skills/demo.mjs': 'export const = ;\n',
  };
  await withFixture(files, async (root) => {
    const result = await runTypecheck({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(files)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'TYPECHECK_PARSE_FAILED'),
        `missing TYPECHECK_PARSE_FAILED for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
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
      'class A {}',
      "/from '.\\/missing.mjs'/.test('x');",
      'class Mixed extends mixin(Base, Number) {}',
      "/from '.\\/missing.mjs'/.test('y');",
      'const fnExpr = function () {} / 2;',
      "const arrowFn = (s) => /from '.\\/missing.mjs'/.test(s);",
      "const tagValue = tag`${/from '.\\/missing.mjs'/.test('x')}`;",
      "const spreadOk = [.../from '.\\/missing.mjs'/.exec('x') ?? []];",
      "const quotient = 10 / /from '.\\/missing.mjs'/.test('x');",
      'const declaredClass = class {} / 2;',
      'const methodObj = { class() {} };',
      'const of = 10; const ofQuotient = of / 2;',
      "while (false) { break",
      "/from '.\\/missing.mjs'/.test('x'); }",
      'class PrivateImports { #import(v) { return v; } m() { return this.#import(1); } }',
      '',
    ].join('\n'),
  };
  await withFixture(validPackageFixture(literalAndSyntaxVariants), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.summary.modules, 3);
  });

  await withFixture(validPackageFixture({
    'src/index.mjs': [
      "import '\\u002e/mod.mjs';",
      "export * from './mod.mjs?cache=1';",
      "export const p = import(('./mod.mjs'));",
      "export const q = import((`./mod.mjs`), {});",
      '',
    ].join('\n'),
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'src/index.mjs': [
      "import './mod.mjs'",
      "/from '.\\/missing.mjs'/.test('a');",
      "export * from './mod.mjs'",
      "/from '.\\/missing.mjs'/.test('b');",
      'const named = 1; export { named }',
      "/from '.\\/missing.mjs'/.test('c');",
      '',
    ].join('\n'),
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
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
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "export const p = import(('./missing.mjs'));\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({
      'src/index.mjs': "export const p = import((`./missing.mjs`), { with: { type: 'json' } });\n",
    })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "import '\\u002e/missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const a = 1; const x = a-- / 2;\nimport './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const ratio = {} / 2;\nimport './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const f = (s) => /'/.test(s); import './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const x = o.default / 2; import './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const y = p.catch(e) / 2; import './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const of = 10; const q = of / 2; import './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "import '.';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "import '..';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({ 'src/index.mjs': "const fnExpr = function () {} / 2; import './missing.mjs';\n" })],
    ['BUILD_IMPORT_UNRESOLVED', validPackageFixture({
      'src/index.mjs': "import './mod.mjs'; import './missing.mjs';\n",
    })],
    ['BUILD_IMPORT_OUTSIDE_ROOT', validPackageFixture({ 'src/index.mjs': "export * from '../../../outside.mjs';\n" })],
    ['BUILD_IMPORT_OUTSIDE_ROOT', validPackageFixture({ 'src/index.mjs': "import '\\u002e\\u002e/\\u002e\\u002e/outside.mjs';\n" })],
    ['BUILD_IMPORT_OUTSIDE_ROOT', validPackageFixture({ 'src/index.mjs': "import '/tmp/outside-step0-gate.mjs';\n" })],
    ['BUILD_IMPORT_OUTSIDE_ROOT', validPackageFixture({ 'src/index.mjs': "import 'file:///tmp/outside-step0-gate.mjs';\n" })],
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


test('build-gate rejects symlink imports omitted by packlist and private import contexts', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-canonical-'));
  try {
    const root = path.join(base, 'repo');
    fs.mkdirSync(path.join(root, 'src', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      bin: { demo: './bin/demo.mjs' },
      files: ['src', 'bin'],
    }));
    fs.writeFileSync(path.join(root, 'src', 'mod.mjs'), 'export const mod = 1;\n');
    fs.writeFileSync(path.join(root, 'src', 'sub', 'real.mjs'), [
      "export * from '../mod.mjs';",
      'class PrivateImport { #import(v) { return v; } m() { return this.#import(2); } }',
      'export { PrivateImport };',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'src', 'index.mjs'), "export * from './link.mjs';\n");
    fs.writeFileSync(path.join(root, 'bin', 'demo.mjs'), "#!/usr/bin/env -S node --\nimport '../src/index.mjs';\n");
    try {
      fs.symlinkSync(path.join(root, 'src', 'sub', 'real.mjs'), path.join(root, 'src', 'link.mjs'));
    } catch {
      t.skip('symlink creation unsupported');
      return;
    }
    const result = runBuild({ root });
    assert.equal(result.ok, false, JSON.stringify(result.findings));
    assert.ok(
      result.findings.some((finding) => finding.path === 'src/index.mjs' && finding.code === 'BUILD_IMPORT_NOT_PACKED'),
      JSON.stringify(result.findings),
    );

    fs.writeFileSync(path.join(root, 'src', 'index.mjs'), "export * from './sub/real.mjs';\n");
    fs.writeFileSync(path.join(root, 'src', 'sub', 'real.mjs'), "export * from '../../../outside.mjs';\n");
    const escaped = runBuild({ root });
    assert.equal(escaped.ok, false);
    assert.ok(
      escaped.findings.some((finding) => finding.path === 'src/sub/real.mjs' && finding.code === 'BUILD_IMPORT_OUTSIDE_ROOT'),
      JSON.stringify(escaped.findings),
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('lint-gate handles R13 label lines, uninitialized regexes, dynamic import args and callback defaults', async () => {
  const focusedFixtures = {
    'test/r13-multiline-break-division.test.mjs': "while (cond) {\n  if (stop) break\n  foo\n  /test.only('x', { only: true })/g\n}\n",
    'test/r13-multiline-continue-division.test.mjs': "while (cond) {\n  if (stop) continue\n  foo\n  /test.only('x', { only: true })/g\n}\n",
    'test/r13-dynamic-trailing-comma.test.mjs': "const { test } = await import('node:test',);\ntest('x', { only: true }, () => {});\n",
    'test/r13-dynamic-options.test.mjs': "const { test } = await import('node:test', { with: {} });\ntest('x', { only: true }, () => {});\n",
    'test/r13-arrow-default-context.test.mjs': "test('p', (t, u = t.test('child', { only: true })) => {});\n",
    'test/r13-function-default-context.test.mjs': "test('p', function (t, u = t.test('child', { only: true })) {});\n",
    'test/r13-var-initialized-before-assign.test.mjs': "test('p', (t) => {\n  t.test('child', { only: true }, () => {});\n  var t = schema;\n});\n",
    'test/r13-var-initializer-rhs-context.test.mjs': "test('p', (t) => {\n  var t = t.test('child', { only: true });\n});\n",
    'test/r13-nested-dynamic-destructure.test.mjs': "const { test: { only: o } } = await import('node:test');\no('x', () => {});\n",
    'test/r13-nested-require-destructure.test.cjs': "const { test: { only: o } } = require('node:test');\no('x', () => {});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  await withFixture({
    'test/r13-u2028-comment.test.mjs': '// note\u2028debugger;\n',
    'test/r13-u2029-comment.test.mjs': '// note\u2029debugger;\n',
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of ['test/r13-u2028-comment.test.mjs', 'test/r13-u2029-comment.test.mjs']) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_DEBUGGER'),
        `missing LINT_DEBUGGER for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'test/r13-same-line-label-regex.test.mjs': "outer: while (cond) {\n  break outer\n  /debugger/.test('x');\n}\n",
    'test/r13-let-uninitialized-regex.test.mjs': "let re\n/debugger/.test(value)\nlet re2\n/test.only('x', { only: true })/.test(value)\nconst ok = 1;\nexport { re, re2, ok };\n",
    'test/r13-let-list-uninitialized-regex.test.mjs': "let a = 1, re\n/test.only('x', { only: true })/.test(value)\nconst ok = a;\nexport { re, ok };\n",
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R13 line terminators and published files allowlist', async () => {
  const brokenCases = [
    ['multiline-break-division', "src/index.mjs", "while (cond) {\n  if (stop) break\n  foo\n  /import('\\.\\/missing.mjs')/g\n}\nexport const x = 1;\n", 'BUILD_IMPORT_UNRESOLVED'],
    ['u2028-comment', "src/index.mjs", '// note\u2028import("./missing.mjs");\nexport const x = 1;\n', 'BUILD_IMPORT_UNRESOLVED'],
    ['u2029-comment', "src/index.mjs", '// note\u2029import("./missing.mjs");\nexport const x = 1;\n', 'BUILD_IMPORT_UNRESOLVED'],
    ['lone-cr-comment', "src/index.mjs", '// note\rimport("./missing.mjs");\nexport const x = 1;\n', 'BUILD_IMPORT_UNRESOLVED'],
  ];
  for (const [name, rel, source, code] of brokenCases) {
    await withFixture(validPackageFixture({ [rel]: source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, false, `${name} should fail`);
      assert.ok(codesFor(result).includes(code), `${name} missing ${code}: ${JSON.stringify(codesFor(result))}`);
    });
  }

  await withFixture(validPackageFixture({
    'src/index.mjs': "import '../scripts/lint-gate.mjs';\nexport const x = 1;\n",
    'scripts/lint-gate.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      bin: { demo: './bin/demo.mjs' },
      files: ['src', 'bin', 'README.md', '!src/excluded.mjs'],
    })}\n`,
    'src/index.mjs': "import './excluded.mjs';\nexport const x = 1;\n",
    'src/excluded.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      bin: { demo: './bin/demo.mjs' },
      files: ['bin', 'README.md'],
    })}\n`,
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_ENTRY_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });

  const cleanCases = [
    ['same-line-label-regex', "outer: while (false) {\n  break outer\n  /import('\\.\\/missing.mjs')/.test('x');\n}\nexport const ok = 1;\n"],
    ['let-uninitialized-regex', "let re\n/import('\\.\\/missing.mjs')/.test(value)\nexport const ok = 1;\n"],
    ['var-uninitialized-regex', "var re\n/import(\"\\.\\/missing.mjs\")/.test(value)\nexport const ok = 1;\n"],
  ];
  for (const [name, source] of cleanCases) {
    await withFixture(validPackageFixture({ 'src/index.mjs': source }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name} should pass: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R14 template arrows, direct node:test expressions, template commas and computed destructuring', async () => {
  const focusedFixtures = {
    'test/r14-direct-require-test.test.cjs': "require('node:test').test('x', { only: true }, () => {});\n",
    'test/r14-direct-await-import-only.test.mjs': "(await import('node:test')).only('x', () => {});\n",
    'test/r14-direct-await-import-test.test.mjs': "(await import('node:test')).test('x', { only: true }, () => {});\n",
    'test/r14-direct-grouped-require-only.test.cjs': "(require('node:test')).only('x', () => {});\n",
    'test/r14-var-template-comma.test.mjs': "test('p', (t) => {\n  var t = `${foo(), t.test('child', { only: true })}`;\n});\n",
    'test/r14-computed-require-test.test.cjs': "const { ['test']: t } = require('node:test');\nt.only('x', () => {});\n",
    'test/r14-computed-require-nested.test.cjs': "const { test: { ['only']: o } } = require('node:test');\no('x', () => {});\n",
    'test/r14-computed-dynamic-only.test.mjs': "const { ['only']: o } = await import('node:test');\no('x', () => {});\n",
    'test/r14-computed-dynamic-nested.test.mjs': "const { test: { ['test']: f } } = await import('node:test');\nf.only('x', () => {});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  const cleanFixtures = {
    'src/r14-template-arrow.cjs': "const f = async () => `\n  ${\n    await /debugger/.test('x')\n  }\n`;\nf();\n",
    'test/r14-clean-direct-unawaited.test.mjs': "(import('node:test')).only('x', () => {});\n",
    'test/r14-clean-direct-helper.test.mjs': "(await import('./helper.mjs')).only('x', { only: true }, () => {});\n",
    'test/r14-clean-direct-require-other.test.cjs': "require('./helper').test('x', { only: true }, () => {});\n",
    'test/r14-clean-direct-promise.test.mjs': "import('node:test').then((m) => { m.test('x', { only: true }, () => {}); });\n",
  };
  await withFixture(cleanFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R14 globs, main/string-bin metadata and template arrows', async () => {
  const cleanCases = [
    ['direct-glob', ['src/*.mjs'], {
      'src/index.mjs': "import './mod.mjs';\nexport const x = 1;\n",
      'src/mod.mjs': 'export const y = 2;\n',
    }],
    ['trailing-star-recursive', ['src/*'], {
      'src/index.mjs': "import './sub/mod.mjs';\nexport const x = 1;\n",
      'src/sub/mod.mjs': 'export const y = 2;\n',
    }],
    ['glob-match-base', ['*.mjs', 'src/index.mjs'], {
      'src/index.mjs': "import './mod.mjs';\nexport const x = 1;\n",
      'src/mod.mjs': 'export const y = 2;\n',
    }],
    ['glob-char-class', ['src/index.mjs', 'src/[ab].mjs'], {
      'src/index.mjs': "import './a.mjs';\nexport const x = 1;\n",
      'src/a.mjs': "export * from './b.mjs';\n",
      'src/b.mjs': 'export const y = 2;\n',
    }],
    ['glob-braces', ['src/index.mjs', 'src/{a,b}.mjs'], {
      'src/index.mjs': "import './a.mjs';\nexport const x = 1;\n",
      'src/a.mjs': "export * from './b.mjs';\n",
      'src/b.mjs': 'export const y = 2;\n',
    }],
  ];
  for (const [name, files, overrides] of cleanCases) {
    await withFixture(validPackageFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        files,
      })}\n`,
      ...overrides,
    }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name} should pass: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({ name: 'fixture', main: './index.mjs', files: ['src'] })}\n`,
    'index.mjs': "import './src/mod.mjs';\nexport const x = 1;\n",
    'src/mod.mjs': 'export const y = 2;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.summary.entrypoints, 1);
  });

  await withFixture({
    'package.json': `${JSON.stringify({ name: 'fixture', bin: './cli.mjs', files: ['src'] })}\n`,
    'cli.mjs': "#!/usr/bin/env -S node --\nimport './src/mod.mjs';\n",
    'src/mod.mjs': 'export const y = 2;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.summary.entrypoints, 1);
  });

  await withFixture({
    'package.json': `${JSON.stringify({ name: 'fixture', bin: { cli: './cli.mjs' }, files: ['src'] })}\n`,
    'cli.mjs': "#!/usr/bin/env -S node --\nimport './src/mod.mjs';\n",
    'src/mod.mjs': 'export const y = 2;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'src/index.mjs': "import './arrow.cjs';\nexport const x = 1;\n",
    'src/arrow.cjs': "const f = async () => `\n  ${\n    await /import('\\.\\/missing.mjs')/.test('x')\n  }\n`;\nf();\n",
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({
    'package.json': `${JSON.stringify({ name: 'fixture', main: './missing.mjs' })}\n`,
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_MAIN_INVALID'), JSON.stringify(codesFor(result)));
  });
});

test('lint-gate handles R15 direct bracket receivers, extracted only aliases and template interpolation scopes', async () => {
  const focusedFixtures = {
    'test/r15-direct-bracket-property-only.test.cjs': "require('node:test')['test'].only('x', () => {});\n",
    'test/r15-direct-bracket-test.test.cjs': "require('node:test')['test']('x', { only: true }, () => {});\n",
    'test/r15-direct-bracket-option-import.test.mjs': "(await import('node:test'))?.['test']('x', { only: true }, () => {});\n",
    'test/r15-direct-bracket-only.test.cjs': "require('node:test')['only']('x', () => {});\n",
    'test/r15-extracted-require-only.test.cjs': "const o = require('node:test').only;\no('x', () => {});\n",
    'test/r15-extracted-import-only.test.mjs': "const o = (await import('node:test')).only;\no('x', () => {});\n",
    'test/r15-extracted-optional-only.test.cjs': "const o = require('node:test')?.only;\no('x', () => {});\n",
  };
  await withFixture(focusedFixtures, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of Object.keys(focusedFixtures)) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  await withFixture({
    'test/r15-template-arrow-shadow.test.mjs': "const f = (test) => `\n${\n test.only('x', () => {});\n}\n`;\nexport { f };\n",
    'test/r15-extracted-test-alias.test.cjs': "const t = require('node:test').test;\nt('x', () => {});\n",
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({
    'test/r15-template-arrow-unshadowed.test.mjs': "const f = () => `\n${\n test.only('x', () => {});\n}\n`;\nexport { f };\n",
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((finding) => finding.code === 'LINT_FOCUSED_TEST'), JSON.stringify(result.findings));
  });
});

test('build-gate handles R15 globstar segments, symlink imports, invalid classes and extglobs', async () => {
  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs'],
    })}\n`,
    'src/index.mjs': "import './sub/mod.mjs';\nexport const x = 1;\n",
    'src/sub/mod.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/**/*.mjs'],
    })}\n`,
    'src/index.mjs': "import './sub/mod.mjs';\nexport const x = 1;\n",
    'src/sub/mod.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  for (const [name, pattern, expectedOk] of [
    ['extglob-plus', 'src/+(index|mod).mjs', true],
    ['extglob-at', 'src/@(index|mod).mjs', true],
    ['extglob-negative-match', 'src/!(other).mjs', true],
    ['extglob-negative-exclude', 'src/!(index).mjs', false],
  ]) {
    await withFixture(validPackageFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        files: [pattern, 'src/mod.mjs'],
      })}\n`,
      'src/index.mjs': "import './mod.mjs';\nexport const x = 1;\n",
      'src/mod.mjs': 'export const y = 2;\n',
    }), async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'src/[z-a].mjs'],
    })}\n`,
    'src/index.mjs': "import './a.mjs';\nexport const x = 1;\n",
    'src/a.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'src/sub/real.mjs'],
    })}\n`,
    'src/index.mjs': "import './link.mjs';\nexport const x = 1;\n",
    'src/sub/real.mjs': 'export const y = 2;\n',
  }, async (root) => {
    try {
      fs.symlinkSync(path.join(root, 'src', 'sub', 'real.mjs'), path.join(root, 'src', 'link.mjs'));
    } catch {
      return;
    }
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(result.findings));
  });
});

test('lint-gate handles R16 static-bracket .only aliases', async () => {
  await withFixture({
    'test/r16-require-bracket-only.test.cjs': "const o = require('node:test')['only'];\no('x', () => {});\n",
    'test/r16-import-bracket-only.test.mjs': "const o = (await import('node:test'))['only'];\no('x', () => {});\n",
    'test/r16-require-bracket-chain.test.cjs': "const o = require('node:test')['test']['only'];\no('x', () => {});\n",
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of [
      'test/r16-require-bracket-only.test.cjs',
      'test/r16-import-bracket-only.test.mjs',
      'test/r16-require-bracket-chain.test.cjs',
    ]) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  await withFixture({
    'test/r16-clean-bracket-test.test.cjs': "const t = require('node:test')['test'];\nt('x', () => {});\n",
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R16 caret-negated classes and nocase file matching', async () => {
  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'src/[^a].mjs'],
    })}\n`,
    'src/index.mjs': "import './a.mjs';\nexport const x = 1;\n",
    'src/a.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'src/*.MJS'],
    })}\n`,
    'src/index.mjs': "import './a.mjs';\nexport const x = 1;\n",
    'src/a.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'SRC/SUB'],
    })}\n`,
    'src/index.mjs': "import './sub/a.mjs';\nexport const x = 1;\n",
    'src/sub/a.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R17 aliases derived from imported node:test bindings', async () => {
  await withFixture({
    'test/r17-named-alias.test.mjs': "import { test } from 'node:test';\nconst o = test.only;\no('x', () => {});\n",
    'test/r17-namespace-alias.test.mjs': "import * as nt from 'node:test';\nconst o = nt.only;\no('x', () => {});\n",
    'test/r17-destructured-namespace.test.mjs': "import * as nt from 'node:test';\nconst { test: { only: o } } = nt;\no('x', () => {});\n",
    'test/r17-destructured-binding.test.mjs': "import { test } from 'node:test';\nconst { only: o } = test;\no('x', () => {});\n",
    'test/r17-later-assignment.test.mjs': "import { test } from 'node:test';\nlet o;\no = test.only;\no('x', () => {});\n",
    'test/r17-initialized-later.test.mjs': "import { test } from 'node:test';\nlet o = null;\no = test.only;\no('x', () => {});\n",
    'test/r17-cjs-derived.test.cjs': "const { test } = require('node:test');\nconst o = test.only;\no('x', () => {});\n",
    'test/r17-dynamic-namespace-derived.test.mjs': "const nt = await import('node:test');\nconst o = nt.only;\no('x', () => {});\n",
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    for (const rel of [
      'test/r17-named-alias.test.mjs',
      'test/r17-namespace-alias.test.mjs',
      'test/r17-destructured-namespace.test.mjs',
      'test/r17-destructured-binding.test.mjs',
      'test/r17-later-assignment.test.mjs',
      'test/r17-initialized-later.test.mjs',
      'test/r17-cjs-derived.test.cjs',
      'test/r17-dynamic-namespace-derived.test.mjs',
    ]) {
      assert.ok(
        result.findings.some((finding) => finding.path === rel && finding.code === 'LINT_FOCUSED_TEST'),
        `missing LINT_FOCUSED_TEST for ${rel}: ${JSON.stringify(result.findings)}`,
      );
    }
  });

  await withFixture({
    'test/r17-clean-copy.test.mjs': "import { test } from 'node:test';\nconst t = test;\nt('x', () => {});\n",
    'test/r17-clean-shadowed-param.test.mjs': "import { test } from 'node:test';\nconst f = (test) => {\n  const o = test.only;\n  o('x', () => {});\n};\nf(test);\n",
    'test/r17-clean-shadowed-namespace.test.mjs': "import * as nt from 'node:test';\nconst f = (nt) => {\n  const o = nt.only;\n  o('x', () => {});\n};\nf(nt);\n",
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('build-gate handles R17 brace ranges and ordered files rules', async () => {
  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'src/foo{1..2}.mjs'],
    })}\n`,
    'src/index.mjs': "import './foo1.mjs';\nexport const x = 1;\n",
    'src/foo1.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs', 'src/letter-{a..c}.mjs'],
    })}\n`,
    'src/index.mjs': "import './letter-b.mjs';\nexport const x = 1;\n",
    'src/letter-b.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src', '!src/generated', 'src/generated'],
    })}\n`,
    'src/index.mjs': "import './generated/mod.mjs';\nexport const x = 1;\n",
    'src/generated/mod.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.mjs' },
      files: ['src', 'src/generated', '!src/generated'],
    })}\n`,
    'src/index.mjs': "import './generated/mod.mjs';\nexport const x = 1;\n",
    'src/generated/mod.mjs': 'export const y = 2;\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(codesFor(result)));
  });
});

test('lint-gate handles R18 scoped focused-test aliases', async () => {
  await withFixture({
    'test/r18-focused-before-plain.test.mjs': [
      "import { test } from 'node:test';",
      '{',
      '  const t = test.only;',
      "  t('focused', () => {});",
      '}',
      '{',
      '  const t = test;',
      "  t('plain', () => {});",
      '}',
      '',
    ].join('\n'),
    'test/r18-plain-before-focused.test.mjs': [
      "import { test } from 'node:test';",
      '{',
      '  const t = test;',
      "  t('plain', () => {});",
      '}',
      '{',
      '  const t = test.only;',
      "  t('focused', () => {});",
      '}',
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings.filter((finding) => finding.code === 'LINT_FOCUSED_TEST');
    assert.deepEqual(
      focused.map((finding) => `${finding.path}:${finding.line}`),
      [
        'test/r18-focused-before-plain.test.mjs:4',
        'test/r18-plain-before-focused.test.mjs:8',
      ],
      JSON.stringify(result.findings),
    );
  });
});

test('build-gate handles R18 packlist ordering, root entries, glob classes and CJS requires', async () => {
  for (const [name, files, expectedOk] of [
    ['positive-specific-before-negative', ['src/index.mjs', 'src/mod.mjs', '!src/mod.mjs'], true],
    ['negative-specific-before-positive', ['src/index.mjs', '!src/mod.mjs', 'src/mod.mjs'], false],
    ['directory-then-specific-negative', ['src', '!src/mod.mjs', 'src'], false],
    ['root-anchored-files-entry', ['/src'], true],
    ['empty-extglob-alternative', ['src/index.mjs', 'src/@(|mod).mjs'], true],
    ['posix-alpha-class', ['src/index.mjs', 'src/[[:alpha:]][[:alpha:]][[:alpha:]].mjs'], true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        files,
      })}\n`,
      'src/index.mjs': "import './mod.mjs';\nexport const x = 1;\n",
      'src/mod.mjs': 'export const y = 2;\n',
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.cjs' },
      files: ['src/index.cjs', 'src/helper.cjs'],
    })}\n`,
    'src/index.cjs': "require('./helper.cjs');\nrequire('./missing.cjs');\n",
    'src/helper.cjs': 'module.exports = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(result.findings));
  });

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.cjs' },
      files: ['src/index.cjs'],
    })}\n`,
    'src/index.cjs': "require('./helper.cjs');\n",
    'src/helper.cjs': 'module.exports = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_NOT_PACKED'), JSON.stringify(result.findings));
  });
});

test('lint-gate handles R19 binding scope, for headers and alias reassignment', async () => {
  await withFixture({
    'test/r19-for-body.test.mjs': [
      "import { test } from 'node:test';",
      "for (const t = test.only; false;) t('x', () => {});",
      '',
    ].join('\n'),
    'test/r19-outer-assignment.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '{ t = test.only; }',
      "t('x', () => {});",
      '',
    ].join('\n'),
    'test/r19-var-hoist.test.mjs': [
      "import { test } from 'node:test';",
      '{ var t = test.only; }',
      "t('x', () => {});",
      '',
    ].join('\n'),
    'test/r19-for-out-of-scope.test.mjs': [
      "import { test } from 'node:test';",
      'for (const t = test.only; false;) {}',
      "t('x', () => {});",
      '',
    ].join('\n'),
    'test/r19-reassigned-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      't = () => {};',
      "t('x', () => {});",
      '',
    ].join('\n'),
    'test/r19-function-var-outside.test.mjs': [
      "import { test } from 'node:test';",
      'function f() { { var t = test.only; } }',
      "t('x', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r19-for-body.test.mjs:2',
      'test/r19-outer-assignment.test.mjs:4',
      'test/r19-var-hoist.test.mjs:3',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R19 brace escapes, padded ranges, multi-bang files and CJS lookup', async () => {
  for (const [name, files, target, expectedOk] of [
    ['negative-padded-include', ['src/index.mjs', 'src/mod{-02..02}.mjs'], 'mod001.mjs', true],
    ['negative-padded-exclude', ['src/index.mjs', 'src/mod{-02..02}.mjs'], 'mod01.mjs', false],
    ['escaped-comma-include', ['src/index.mjs', 'src/{a\\,b,c}.mjs'], 'a,b.mjs', true],
    ['escaped-comma-exclude', ['src/index.mjs', 'src/{a\\,b,c}.mjs'], 'b.mjs', false],
    ['escaped-caret-class-include', ['src/index.mjs', 'src/[\\^a].mjs'], 'b.mjs', true],
    ['escaped-caret-class-exclude', ['src/index.mjs', 'src/[\\^a].mjs'], 'a.mjs', false],
    ['multiple-leading-bangs', ['src/index.mjs', '!!src/mod.mjs'], 'mod.mjs', true],
    ['escaped-dot-pattern', ['src/index.mjs', 'src/mod\\.mjs'], 'mod.mjs', true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        files,
      })}\n`,
      'src/index.mjs': `import './${target}';\nexport const x = 1;\n`,
      [`src/${target}`]: 'export const y = 2;\n',
      'src/mod.mjs': 'export const y = 2;\n',
      'src/mod001.mjs': 'export const y = 3;\n',
      'src/mod01.mjs': 'export const y = 4;\n',
      'src/a,b.mjs': 'export const z = 1;\n',
      'src/b.mjs': 'export const z = 2;\n',
      'src/a.mjs': 'export const z = 3;\n',
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  for (const [name, files, specifier, extras] of [
    ['extension-js', ['src/index.cjs', 'src/helper.js'], './helper', { 'src/helper.js': 'module.exports = 1;\n' }],
    ['extension-json', ['src/index.cjs', 'src/helper.json'], './helper', { 'src/helper.json': '{"value":1}\n' }],
    ['directory-index', ['src/index.cjs', 'src/helpers'], './helpers', { 'src/helpers/index.js': 'module.exports = 2;\n' }],
    ['package-main-directory', ['src/index.cjs', 'src/pkg'], './pkg', {
      'src/pkg/package.json': '{"main":"./lib"}\n',
      'src/pkg/lib/index.js': 'module.exports = 3;\n',
    }],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.cjs' },
        files,
      })}\n`,
      'src/index.cjs': `require('${specifier}');\n`,
      ...extras,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.cjs' },
      files: ['src/index.cjs'],
    })}\n`,
    'src/index.cjs': "require('./missing');\n",
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(result.findings));
  });
});

test('lint-gate handles R20 shadowed declarations, parenthesized targets and for initializers', async () => {
  await withFixture({
    'test/r20-shadow-uninitialized.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      "t('before', () => {});",
      '{',
      '  let t;',
      '  t = () => {};',
      '}',
      "t('after', () => {});",
      '',
    ].join('\n'),
    'test/r20-shadow-inner-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      '{',
      '  let t;',
      '  t = () => {};',
      "  t('inner', () => {});",
      '}',
      '',
    ].join('\n'),
    'test/r20-paren-target-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      '(t) = () => {};',
      "t('clean', () => {});",
      '',
    ].join('\n'),
    'test/r20-for-init-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      'for (t = () => {}; false;);',
      "t('clean', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r20-shadow-uninitialized.test.mjs:3',
      'test/r20-shadow-uninitialized.test.mjs:8',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R20 slashless glob pruning, brace directory prefixes and module.require', async () => {
  for (const [name, entry, files, fixture, expectedOk] of [
    ['slashless-glob-nested-excluded', './src/index.mjs', ['*.mjs'], {
      'src/index.mjs': 'export const x = 1;\n',
    }, false],
    ['slashless-glob-root-included', './index.mjs', ['*.mjs'], {
      'index.mjs': 'export const x = 1;\n',
    }, true],
    ['slashless-glob-traversal-enabled', './src/index.mjs', ['src/*.txt', '*.mjs'], {
      'src/index.mjs': "import './mod.mjs';\nexport const x = 1;\n",
      'src/mod.mjs': 'export const y = 2;\n',
    }, true],
    ['brace-literal-directory-no-recursion', './src/adapters/index.mjs', ['src/{adapters,utils}'], {
      'src/adapters/index.mjs': 'export const x = 1;\n',
    }, false],
    ['brace-globstar-directory', './src/adapters/index.mjs', ['src/{adapters,utils}/**'], {
      'src/adapters/index.mjs': 'export const x = 1;\n',
    }, true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': entry },
        files,
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.cjs' },
      files: ['src/index.cjs', 'src/helper.cjs'],
    })}\n`,
    'src/index.cjs': "module.require('./helper.cjs');\n",
    'src/helper.cjs': 'module.exports = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.cjs' },
      files: ['src/index.cjs'],
    })}\n`,
    'src/index.cjs': "module.require('./missing.cjs');\n",
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_IMPORT_UNRESOLVED'), JSON.stringify(result.findings));
  });
});

test('typecheck-gate scans JavaScript modules outside legacy directories', async () => {
  await withFixture({ 'lib/index.mjs': 'export const = ;\n' }, async (root) => {
    const result = await runTypecheck({ root });
    assert.equal(result.ok, false);
    assert.deepEqual(codesFor(result), ['TYPECHECK_PARSE_FAILED']);
    assert.equal(result.findings[0].path, 'lib/index.mjs');
  });
  await withFixture({
    'tools/ok.mjs': 'export const ok = 1;\n',
    'node_modules/pkg/broken.mjs': 'export const = ;\n',
  }, async (root) => {
    const result = await runTypecheck({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
});

test('lint-gate handles R21 alias chains, deferred clears, destructuring and labels', async () => {
  await withFixture({
    'test/r21-alias-chain.test.mjs': [
      "import { test } from 'node:test';",
      'const focused = test.only;',
      'const alias = focused;',
      "alias('x', () => {});",
      '',
    ].join('\n'),
    'test/r21-deferred-clear.test.mjs': [
      "import { test } from 'node:test';",
      'let focused = test.only;',
      'function neverCalled() { focused = () => {}; }',
      "focused('still focused', () => {});",
      '',
    ].join('\n'),
    'test/r21-branch-clear.test.mjs': [
      "import { test } from 'node:test';",
      'let focused = test.only;',
      'if (false) { focused = () => {}; }',
      "focused('still focused', () => {});",
      '',
    ].join('\n'),
    'test/r21-destructure-alias.test.mjs': [
      'let t;',
      "({ test: t } = require('node:test'));",
      "t.only('x', () => {});",
      '',
    ].join('\n'),
    'test/r21-destructure-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      '({ a: t } = other);',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r21-array-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      '[t] = other;',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r21-label-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      'label: t = () => {};',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r21-block-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      '{ t = () => {}; }',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r21-arrow-deferred.test.mjs': [
      "import { test } from 'node:test';",
      'let focused = test.only;',
      'const neverCalled = () => focused = () => {};',
      "focused('still focused', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r21-alias-chain.test.mjs:4',
      'test/r21-arrow-deferred.test.mjs:4',
      'test/r21-branch-clear.test.mjs:4',
      'test/r21-deferred-clear.test.mjs:4',
      'test/r21-destructure-alias.test.mjs:3',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R21 optional requires, browser, exclusions, extglobs and wildcard exports', async () => {
  for (const [name, files, specifier, expectedOk] of [
    ['optional-require', ['src/index.cjs', 'src/helper.cjs'], "require?.('./helper.cjs')", true],
    ['module-optional-require', ['src/index.cjs', 'src/helper.cjs'], "module.require?.('./helper.cjs')", true],
    ['grouped-optional-require', ['src/index.cjs', 'src/helper.cjs'], "(module.require)?.('./helper.cjs')", true],
    ['optional-require-missing', ['src/index.cjs'], "require?.('./missing.cjs')", false],
    ['module-optional-require-missing', ['src/index.cjs'], "module.require?.('./missing.cjs')", false],
    ['grouped-optional-require-missing', ['src/index.cjs'], "(module.require)?.('./missing.cjs')", false],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.cjs' },
        files,
      })}\n`,
      'src/index.cjs': `${specifier};\n`,
      ...(files.includes('src/helper.cjs') ? { 'src/helper.cjs': 'module.exports = 1;\n' } : {}),
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      browser: './src/browser.mjs',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs'],
    })}\n`,
    'src/index.mjs': "import './browser.mjs';\n",
    'src/browser.mjs': 'export const browser = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });
  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      browser: './src/missing.mjs',
      exports: { '.': './src/index.mjs' },
      files: ['src/index.mjs'],
    })}\n`,
    'src/index.mjs': 'export const x = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(codesFor(result).includes('BUILD_BROWSER_INVALID'), JSON.stringify(result.findings));
  });

  for (const [name, files, imports, fixture, expectedOk] of [
    ['package-lock-entry-excluded', ['package-lock.json'], [], {
      'package-lock.json': 'export const x = 1;\n',
    }, false],
    ['npmrc-import-excluded', ['src/index.mjs', '.npmrc'], ['./../.npmrc'], {
      'src/index.mjs': "import './../.npmrc';\n",
      '.npmrc': 'x=1\n',
    }, false],
    ['node-modules-import-excluded', ['src/index.mjs'], ['./../node_modules/pkg/x.mjs'], {
      'src/index.mjs': "import './../node_modules/pkg/x.mjs';\n",
      'node_modules/pkg/x.mjs': 'export const x = 1;\n',
    }, false],
    ['default-dsstore-excluded', null, [], {
      '.DS_Store': 'data\n',
    }, false],
    ['explicit-dsstore-included', ['.DS_Store'], [], {
      '.DS_Store': 'data\n',
    }, true],
  ]) {
    const exportsPath = files === null ? '.DS_Store' : files.find((entry) => !entry.includes('index.mjs')) ?? '.DS_Store';
    const entry = name.includes('import')
      ? './src/index.mjs'
      : name.includes('package-lock') ? './package-lock.json' : './.DS_Store';
    const pkg = { name: 'fixture', exports: { '.': entry } };
    if (files !== null) pkg.files = files;
    await withFixture({
      'package.json': `${JSON.stringify(pkg)}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name} ${exportsPath}: ${JSON.stringify(result.findings)}`);
    });
  }

  for (const [name, pattern, target, expectedOk] of [
    ['extglob-suffix-slash-excluded', 'src/!(test)**', 'src/foo/index.mjs', false],
    ['extglob-suffix-other-included', 'src/!(test)**', 'src/foox.mjs', true],
    ['extglob-suffix-prefix-excluded', 'src/!(test)**', 'src/testing.mjs', false],
    ['extglob-inverse-alt-included', 'src/!(foo|bar)*/index.mjs', 'src/foo/index.mjs', true],
    ['extglob-inverse-other-included', 'src/!(foo|bar)*/index.mjs', 'src/test/index.mjs', true],
    ['extglob-inverse-prefixed-excluded', 'src/!(foo|bar)*/index.mjs', 'src/foox/index.mjs', false],
    ['class-slash-excluded', 'src[a/]index.mjs', 'src/index.mjs', false],
    ['class-slash-literal-excluded', 'src[a/]index.mjs', 'srcaindex.mjs', false],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        files: [pattern],
      })}\n`,
      [target]: 'export const x = 1;\n',
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { './*': './src/*.mjs' },
      files: ['src'],
    })}\n`,
    'src/a.mjs': 'export const a = 1;\n',
    'src/b.mjs': 'export const b = 2;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/index.cjs' },
      files: ['src/index.cjs', 'src/pkg/package.json', 'src/pkg/index.js'],
    })}\n`,
    'src/index.cjs': "require('./pkg');\n",
    'src/pkg/package.json': '{ invalid\n',
    'src/pkg/index.js': 'module.exports = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((finding) => finding.code === 'BUILD_PACKAGE_INVALID'
      && finding.path === 'src/pkg/package.json'), JSON.stringify(result.findings));
  });
});

test('lint-gate handles R22 try regions, chained and array aliases and compound clears', async () => {
  await withFixture({
    'test/r22-chained.test.mjs': [
      "import { test } from 'node:test';",
      'let g, f;',
      'g = f = test.only;',
      "g('focused', () => {});",
      '',
    ].join('\n'),
    'test/r22-array-destructure.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '[t] = [test.only];',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r22-try-deferred.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      'try {',
      '  throw new Error();',
      '  t = () => {};',
      '} catch {}',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r22-and-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      't &&= () => {};',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r22-array-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      '[t] = [() => {}];',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r22-or-keep.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      't ||= () => {};',
      "t('focused', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r22-array-destructure.test.mjs:4',
      'test/r22-chained.test.mjs:4',
      'test/r22-or-keep.test.mjs:4',
      'test/r22-try-deferred.test.mjs:7',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R22 slash extglobs, empty alternatives and dollar braces', async () => {
  for (const [name, pattern, target, fixture, expectedOk] of [
    ['extglob-slash-zero-excluded', 'a/*(b/c)d', 'a/d', {
      'a/d': 'export const x = 1;\n',
    }, false],
    ['extglob-slash-literal-included', 'a/*(b/c)d', 'a/(b/c)d', {
      'a/(b/c)d': 'export const x = 1;\n',
    }, true],
    ['negative-empty-trailing-included', 'a/!(a|)b', 'a/ab', {
      'a/ab': 'export const x = 1;\n',
    }, true],
    ['negative-empty-trailing-short-excluded', 'a/!(a|)b', 'a/b', {
      'a/b': 'export const x = 1;\n',
    }, false],
    ['dollar-brace-literal-excluded', 'src/${a,b}.js', 'src/$a.js', {
      'src/$a.js': 'export const x = 1;\n',
    }, false],
    ['dollar-brace-literal-included', 'src/${a,b}.js', 'src/${a,b}.js', {
      'src/${a,b}.js': 'export const x = 1;\n',
    }, true],
    ['dollar-brace-then-expand-included', 'src/${a,b}{a,b}.js', 'src/${a,b}a.js', {
      'src/${a,b}a.js': 'export const x = 1;\n',
    }, true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        files: [pattern],
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R23 conditional aliases, compound assignments, nested destructuring and only bindings', async () => {
  await withFixture({
    'test/r23-conditional.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      'if (process.env.FLAG) t = test.only;',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r23-function-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      'function wire() { t = test.only; }',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r23-and-alias.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 1;',
      'run &&= test.only;',
      "run('focused', () => {});",
      '',
    ].join('\n'),
    'test/r23-or-alias.test.mjs': [
      "import { test } from 'node:test';",
      'let run;',
      'run ||= test.only;',
      "run('focused', () => {});",
      '',
    ].join('\n'),
    'test/r23-nested-array.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '[[t]] = [[test.only]];',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r23-chained-array.test.mjs': [
      "import { test } from 'node:test';",
      'let g, t;',
      'g = [t] = [test.only];',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r23-or-truthy-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 1;',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r23-and-falsy-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 0;',
      'run &&= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r23-only-import-clean.test.mjs': [
      "import { test as only } from 'node:test';",
      "only('plain', () => {});",
      '',
    ].join('\n'),
    'test/r23-only-const-clean.test.mjs': [
      "import { test } from 'node:test';",
      'const only = test;',
      "only('plain', () => {});",
      '',
    ].join('\n'),
    'test/r23-only-import-focused.test.mjs': [
      "import { only } from 'node:test';",
      "only('focused', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r23-and-alias.test.mjs:4',
      'test/r23-chained-array.test.mjs:4',
      'test/r23-conditional.test.mjs:4',
      'test/r23-nested-array.test.mjs:4',
      'test/r23-only-import-focused.test.mjs:2',
      'test/r23-or-alias.test.mjs:4',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R23 nested exports, subdirectory ignores, brace literals and dot-underscore dirs', async () => {
  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { './*': './src/*.mjs' },
      files: ['src/index.mjs'],
    })}\n`,
    'src/index.mjs': 'export const a = 1;\n',
    'src/nested/b.mjs': 'export const b = 2;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((finding) => finding.code === 'BUILD_ENTRY_NOT_PACKED'
      && finding.path === 'src/nested/b.mjs'), JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'src/index.mjs': "export { value } from './internal.mjs';\n",
    'src/internal.mjs': 'export const value = 1;\n',
    'src/.npmignore': 'internal.mjs\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((finding) => finding.code === 'BUILD_IMPORT_NOT_PACKED'
      && finding.path === 'src/index.mjs'), JSON.stringify(result.findings));
  });

  await withFixture(validPackageFixture({
    'src/index.mjs': "export { value } from './internal.mjs';\n",
    'src/internal.mjs': 'export const value = 1;\n',
    'src/.npmignore': '!internal.mjs\n',
    'src/.gitignore': 'internal.mjs\n',
  }), async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/{v}/a.js' },
      files: ['src/{v}/{a,b}.js'],
    })}\n`,
    'src/{v}/a.js': 'export const x = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
  });

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/._hidden/index.mjs' },
    })}\n`,
    'src/._hidden/index.mjs': 'export const x = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((finding) => finding.code === 'BUILD_ENTRY_NOT_PACKED'
      && finding.path === 'src/._hidden/index.mjs'), JSON.stringify(result.findings));
  });


  for (const [name, target, pkg, fixture, expectedOk] of [
    ['root-ignore-negates-default', '.DS_Store', {}, {
      '.DS_Store': 'data\n',
      '.npmignore': '!.DS_Store\n',
    }, true],
    ['child-default-reapplies-after-root-negation', 'src/.DS_Store', {}, {
      'src/.DS_Store': 'data\n',
      '.npmignore': '!.DS_Store\n',
    }, false],
    ['child-ignore-negates-default', 'src/.DS_Store', { files: ['src'] }, {
      'src/index.mjs': 'export const x = 1;\n',
      'src/.DS_Store': 'data\n',
      'src/.npmignore': '!.DS_Store\n',
    }, true],
    ['child-ignore-excludes-directory-tree', 'src/sub/a.js', { files: ['src'] }, {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/a.js': 'export const a = 1;\n',
      'src/.npmignore': 'sub\n',
    }, false],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        ...pkg,
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R24 grouped assignments, known-value scopes, nested destructuring and static blocks', async () => {
  await withFixture({
    'test/r24-paren-grouped.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '(t = test.only);',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-conditional-grouped.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      'cond && (t = test.only);',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-paren-lhs.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '(t) = test.only;',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-known-shadow.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 0;',
      '{ let run = 1; }',
      'run ||= test.only;',
      "run('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-known-shadow-truthy-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 1;',
      '{ let run = 0; }',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r24-known-shadow-and-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 0;',
      '{ let run = 1; }',
      'run &&= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r24-known-reassign-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = 0;',
      'run = 1;',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r24-nested-object-array.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '({ a: [t] } = { a: [test.only] });',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-nested-object-object.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '({ a: { b: t } } = { a: { b: test.only } });',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-array-object.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '[{ a: t }] = [{ a: test.only }];',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-do-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      'do { t = () => {}; } while (false);',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r24-static-alias.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      'class C { static { t = test.only; } }',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r24-static-clear-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t = test.only;',
      'class C { static { t = () => {}; } }',
      "t('plain', () => {});",
      '',
    ].join('\n'),
    'test/r24-static-in-function-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      'function f() { class C { static { t = test.only; } } }',
      "t('plain', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r24-array-object.test.mjs:4',
      'test/r24-conditional-grouped.test.mjs:4',
      'test/r24-known-shadow.test.mjs:5',
      'test/r24-nested-object-array.test.mjs:4',
      'test/r24-nested-object-object.test.mjs:4',
      'test/r24-paren-grouped.test.mjs:4',
      'test/r24-paren-lhs.test.mjs:4',
      'test/r24-static-alias.test.mjs:4',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R24 per-directory ignore defaults, fs failures, nested braces and files order', async () => {
  for (const [name, target, pkg, fixture, expectedOk] of [
    ['hidden-child-neg', 'src/._hidden/a.js', { files: ['src'] }, {
      'src/._hidden/a.js': 'export const x = 1;\n',
      'src/.npmignore': '!a.js\n',
    }, false],
    ['hidden-child-dirglob', 'src/._hidden/a.js', { files: ['src'] }, {
      'src/._hidden/a.js': 'export const x = 1;\n',
      'src/.npmignore': '!._*/**\n',
    }, true],
    ['hidden-child-dirname', 'src/._hidden/a.js', { files: ['src'] }, {
      'src/._hidden/a.js': 'export const x = 1;\n',
      'src/.npmignore': '!._hidden/\n',
    }, false],
    ['hidden-root-dirglob', 'src/._hidden/a.js', { files: ['src'] }, {
      'src/._hidden/a.js': 'export const x = 1;\n',
      '.npmignore': '!**/._*/**\n',
    }, false],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        files: pkg.files,
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  for (const [name, fixt, expectedPath] of [
    ['root', {
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        files: ['src'],
      })}\n`,
      'src/index.mjs': 'export const x = 1;\n',
      '.npmignore': 'tmp\n',
    }, '.npmignore'],
    ['child', {
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/index.mjs' },
        files: ['src'],
      })}\n`,
      'src/index.mjs': 'export const x = 1;\n',
      'src/.npmignore': 'tmp\n',
    }, 'src/.npmignore'],
  ]) {
    await withFixture(fixt, async (root) => {
      const target = path.join(root, expectedPath);
      fs.chmodSync(target, 0o000);
      try {
        const result = runBuild({ root });
        assert.equal(result.ok, false, name);
        assert.ok(result.findings.some((finding) => finding.code === 'BUILD_FS_READ_FAILED'
          && finding.path === expectedPath), `${name}: ${JSON.stringify(result.findings)}`);
      } finally {
        fs.chmodSync(target, 0o644);
      }
    });
  }

  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './src/locked/*.mjs' },
      files: ['src'],
    })}\n`,
    'src/locked/a.mjs': 'export const x = 1;\n',
  }, async (root) => {
    const locked = path.join(root, 'src', 'locked');
    fs.chmodSync(locked, 0o000);
    try {
      const result = runBuild({ root });
      assert.equal(result.ok, false);
      assert.ok(result.findings.some((finding) => finding.code === 'BUILD_FS_READ_FAILED'
        && finding.path === 'src/locked'), JSON.stringify(result.findings));
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  for (const [name, pattern, target, fixture, expectedOk] of [
    ['nested-brace-a', 'src/{{a,b}}.js', 'src/{a}.js', {
      'src/{a}.js': 'export const x = 1;\n',
    }, true],
    ['nested-brace-b', 'src/{{a,b}}.js', 'src/{b}.js', {
      'src/{b}.js': 'export const x = 1;\n',
    }, true],
    ['nested-brace-product', 'src/{{a,b}{c,d}}.js', 'src/{ad}.js', {
      'src/{ad}.js': 'export const x = 1;\n',
    }, true],
    ['nested-brace-unexpanded', 'src/{{a,b}}.js', 'src/a.js', {
      'src/a.js': 'export const x = 1;\n',
    }, false],
    ['brace-literal-preserved', 'src/{v}/{a,b}.js', 'src/{v}/a.js', {
      'src/{v}/a.js': 'export const x = 1;\n',
    }, true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        files: [pattern],
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }

  for (const [name, files, expectedOk] of [
    ['dir-neg-spec', ['src', '!src/b.js', 'src/b.js'], true],
    ['spec-neg', ['src/b.js', '!src/b.js'], true],
    ['neg-spec', ['!src/b.js', 'src/b.js'], false],
    ['neg-spec-neg', ['!src/b.js', 'src/b.js', '!src/b.js'], false],
    ['dir-neg-only', ['src', '!src/b.js'], false],
    ['dir-spec-only', ['src', 'src/b.js'], true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': './src/b.js' },
        files,
      })}\n`,
      'src/b.js': 'export const x = 1;\n',
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R25 grouped alias RHS, object rest namespaces and function truthiness', async () => {
  await withFixture({
    'test/r25-grouped-decl.test.mjs': [
      "import { test } from 'node:test';",
      'const t = (test.only);',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-grouped-chain.test.mjs': [
      "import { test } from 'node:test';",
      'const t = (test).only;',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-grouped-assign-object.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '({ a: t } = ({ a: test.only }));',
      "t('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-rest-import.test.mjs': [
      "import * as test from 'node:test';",
      'const { ...rest } = test;',
      "rest.only('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-rest-require.test.mjs': [
      "const { ...rest } = require('node:test');",
      "rest.only('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-rest-reassigned.test.mjs': [
      "import * as test from 'node:test';",
      'let rest;',
      '({ ...rest } = test);',
      "rest.only('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-rest-clean.test.mjs': [
      "import * as test from 'node:test';",
      "const { ...rest } = require('./other');",
      "rest.only('plain', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-arrow-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = () => {};',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-function-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = function () {};',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-class-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = class {};',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-regex-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = /x/;',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-async-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = async () => {};',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-and-arrow.test.mjs': [
      "import { test } from 'node:test';",
      'let run = () => {};',
      'run &&= test.only;',
      "run('focused', () => {});",
      '',
    ].join('\n'),
    'test/r25-truthy-empty-string.test.mjs': [
      "import { test } from 'node:test';",
      "let run = '';",
      'run ||= test.only;',
      "run('focused', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r25-grouped-assign-object.test.mjs:4',
      'test/r25-grouped-chain.test.mjs:3',
      'test/r25-grouped-decl.test.mjs:3',
      'test/r25-rest-import.test.mjs:3',
      'test/r25-rest-reassigned.test.mjs:4',
      'test/r25-rest-require.test.mjs:2',
      'test/r25-truthy-and-arrow.test.mjs:4',
      'test/r25-truthy-empty-string.test.mjs:4',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R25 ignore braces and negative extglob suffixes', async () => {
  for (const [name, fixture, pkg, target, expectedOk] of [
    ['ignore-brace-pos', {
      'src/index.mjs': 'export const x = 1;\n',
      '.npmignore': '*.{cjs,mjs}\n',
    }, {}, 'src/index.mjs', false],
    ['ignore-brace-neg', {
      'src/index.mjs': 'export const x = 1;\n',
      '.npmignore': '*.mjs\n!index.{js,mjs}\n',
    }, {}, 'src/index.mjs', true],
    ['ignore-brace-neg-a', {
      'src/a.js': 'export const x = 1;\n',
      'src/b.js': 'export const x = 1;\n',
      '.npmignore': '*.{js,mjs}\n!a.{js,mjs}\n',
    }, {}, 'src/a.js', true],
    ['ignore-brace-neg-b', {
      'src/a.js': 'export const x = 1;\n',
      'src/b.js': 'export const x = 1;\n',
      '.npmignore': '*.{js,mjs}\n!a.{js,mjs}\n',
    }, {}, 'src/b.js', false],
    ['extglob-neg-suffix-aa', {
      'src/aa.mjs': 'export const x = 1;\n',
    }, { files: ['src/@(a|b)!(a.mjs|b.mjs)*'] }, 'src/aa.mjs', false],
    ['extglob-neg-suffix-ax', {
      'src/ax.mjs': 'export const x = 1;\n',
    }, { files: ['src/@(a|b)!(a.mjs|b.mjs)*'] }, 'src/ax.mjs', true],
    ['extglob-start-star-foo', {
      'src/foo.mjs': 'export const x = 1;\n',
    }, { files: ['src/!(foo)*'] }, 'src/foo.mjs', false],
    ['extglob-start-star-foox', {
      'src/foox.mjs': 'export const x = 1;\n',
    }, { files: ['src/!(foo)*'] }, 'src/foox.mjs', false],
    ['extglob-mid-star-ab', {
      'src/ab.mjs': 'export const x = 1;\n',
    }, { files: ['src/a!(b|c)*'] }, 'src/ab.mjs', false],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        ...pkg,
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R26 grouped member chains, bare async params and computed template keys', async () => {
  await withFixture({
    'test/r26-group-chain-ns.test.mjs': [
      "import * as nt from 'node:test';",
      'const focused = (nt.test).only;',
      "focused('x', () => {});",
      '',
    ].join('\n'),
    'test/r26-group-chain-nested.test.mjs': [
      "import * as nt from 'node:test';",
      'const focused = ((nt.test)).only;',
      "focused('x', () => {});",
      '',
    ].join('\n'),
    'test/r26-group-chain-clean.test.mjs': [
      "import * as nt from 'node:test';",
      'const callee = (nt.test);',
      "callee('plain', () => {});",
      '',
    ].join('\n'),
    'test/r26-async-param-clean.test.mjs': [
      "import { test } from 'node:test';",
      'let run = async => {};',
      'run ||= test.only;',
      "run('plain', () => {});",
      '',
    ].join('\n'),
    'test/r26-async-param-focused.test.mjs': [
      "import { test } from 'node:test';",
      'let run = async => {};',
      'run &&= test.only;',
      "run('focused', () => {});",
      '',
    ].join('\n'),
    'test/r26-template-key.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '({ [`x`]: t } = { x: test.only });',
      "t('x', () => {});",
      '',
    ].join('\n'),
    'test/r26-template-key-nested.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '({ a: { [`x`]: t } } = { a: { x: test.only } });',
      "t('x', () => {});",
      '',
    ].join('\n'),
    'test/r26-template-key-pattern.test.mjs': [
      "import { test } from 'node:test';",
      'let t;',
      '({ [`x`]: t } = { [`x`]: test.only });',
      "t('x', () => {});",
      '',
    ].join('\n'),
  }, async (root) => {
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r26-async-param-focused.test.mjs:4',
      'test/r26-group-chain-nested.test.mjs:3',
      'test/r26-group-chain-ns.test.mjs:3',
      'test/r26-template-key-nested.test.mjs:4',
      'test/r26-template-key-pattern.test.mjs:4',
      'test/r26-template-key.test.mjs:4',
    ], JSON.stringify(result.findings));
  });
});

test('build-gate handles R26 ignore bangs, nested explicit files and extglob suffixes', async () => {
  for (const [name, fixture, pkg, target, expectedOk] of [
    ['ignore-bang2', {
      'secret.mjs': 'export const x = 1;\n',
      '.npmignore': '!!secret.mjs\n',
    }, {}, 'secret.mjs', false],
    ['ignore-bang3', {
      'secret.mjs': 'export const x = 1;\n',
      '.npmignore': '!!!secret.mjs\n',
    }, {}, 'secret.mjs', true],
    ['ignore-bang2-space', {
      'secret.mjs': 'export const x = 1;\n',
      '.npmignore': ' !secret.mjs\n',
    }, {}, 'secret.mjs', true],
    ['nested-explicit-parent-neg', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/.npmignore': 'entry.mjs\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/index.mjs', 'src/sub/entry.mjs'] }, 'src/sub/entry.mjs', false],
    ['nested-explicit-dir-neg', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/.npmignore': 'entry.mjs\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/sub'] }, 'src/sub/entry.mjs', true],
    ['nested-explicit-glob-neg', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/.npmignore': 'entry.mjs\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/sub/**'] }, 'src/sub/entry.mjs', true],
    ['extglob-empty-suffix-a', {
      'src/a': 'export const y = 1;\n',
      'src/index.cjs': 'export const x = 1;\n',
    }, { files: ['src/index.cjs', 'src/@(a|b)!(a.mjs|b.mjs)*'] }, 'src/a', true],
    ['extglob-empty-suffix-amjs', {
      'src/a.mjs': 'export const y = 1;\n',
      'src/index.cjs': 'export const x = 1;\n',
    }, { files: ['src/index.cjs', 'src/@(a|b)!(a.mjs|b.mjs)*'] }, 'src/a.mjs', true],
    ['extglob-empty-suffix-aamjs', {
      'src/aa.mjs': 'export const y = 1;\n',
      'src/index.cjs': 'export const x = 1;\n',
    }, { files: ['src/index.cjs', 'src/@(a|b)!(a.mjs|b.mjs)*'] }, 'src/aa.mjs', false],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        ...pkg,
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }
});

test('lint-gate handles R27 require forms, source-phase imports and symlinked test files', async () => {
  await withFixture({
    'target-focus.mjs': "import { test } from 'node:test';\ntest.only('x', () => {});\n",
    'test/r27-module-require.test.cjs': "const t = module.require('node:test'); t.only('x', () => {});\n",
    'test/r27-grouped-require.test.cjs': "const t = (require)('node:test'); t.only('x', () => {});\n",
    'test/r27-optional-require.test.cjs': "const t = require?.('node:test'); t.only('x', () => {});\n",
    'test/r27-direct-module-require.test.cjs': "module.require('node:test').only('x', () => {});\n",
    'test/r27-clean-require.test.mjs': "const t = require('node:fs'); t.only('x', () => {});\n",
    'src/r27-source-import.mjs': "import source mod from './mod.wasm'\n/debugger/.test('x');\n",
  }, async (root) => {
    fs.symlinkSync(path.join(root, 'target-focus.mjs'), path.join(root, 'test', 'r27-link.test.mjs'));
    const result = runLint({ root });
    assert.equal(result.ok, false);
    const focused = result.findings
      .filter((finding) => finding.code === 'LINT_FOCUSED_TEST')
      .map((finding) => `${finding.path}:${finding.line}`)
      .sort();
    assert.deepEqual(focused, [
      'test/r27-direct-module-require.test.cjs:1',
      'test/r27-grouped-require.test.cjs:1',
      'test/r27-link.test.mjs:2',
      'test/r27-module-require.test.cjs:1',
      'test/r27-optional-require.test.cjs:1',
    ], JSON.stringify(result.findings));
    assert.deepEqual(codesFor(result), [
      'LINT_FOCUSED_TEST',
      'LINT_FOCUSED_TEST',
      'LINT_FOCUSED_TEST',
      'LINT_FOCUSED_TEST',
      'LINT_FOCUSED_TEST',
    ]);
  });
});

test('build-gate handles R27 files glob exactness, required rules, extglobs and default overrides', async () => {
  for (const [name, fixture, pkg, target, expectedOk] of [
    ['starstarstar', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/.npmignore': 'entry.mjs\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/sub/**/*'] }, 'src/sub/entry.mjs', true],
    ['required-only-depth-one', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/index.mjs': 'export const y = 1;\n',
      'src/sub/.npmignore': 'index.mjs\n',
    }, { files: ['src/index.mjs', 'src/sub'] }, 'src/sub/index.mjs', false],
    ['exact-dir-brace', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/{sub,zzz}'] }, 'src/sub/entry.mjs', true],
    ['exact-dir-question', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/su?'] }, 'src/sub/entry.mjs', true],
    ['exact-dir-extglob', {
      'src/index.mjs': 'export const x = 1;\n',
      'src/sub/entry.mjs': 'export const y = 1;\n',
      'src/sub/.npmignore': '!entry.mjs\n',
    }, { files: ['src/@(sub)'] }, 'src/sub/entry.mjs', true],
    ['main-nested-ignore', {
      'dist/index.js': 'export const x = 1;\n',
      'dist/.npmignore': 'index.js\n',
    }, { files: ['dist'], main: 'dist/index.js' }, 'dist/index.js', false],
    ['bin-nested-ignore', {
      'dist/index.js': '#!/usr/bin/env node\nexport const x = 1;\n',
      'dist/.npmignore': 'index.js\n',
    }, { files: ['dist'], bin: { demo: 'dist/index.js' } }, 'dist/index.js', false],
    ['browser-nested-ignore', {
      'dist/index.js': 'export const x = 1;\n',
      'dist/.npmignore': 'index.js\n',
    }, { files: ['dist'], browser: 'dist/index.js' }, 'dist/index.js', false],
    ['extglob-escaped-pipe-a', {
      'd/index.mjs': 'export const x = 1;\n',
      'd/a.mjs': 'export const y = 1;\n',
      'd/b.mjs': 'export const z = 1;\n',
    }, { files: ['d/index.mjs', 'd/@(a\\|b|c).mjs'] }, 'd/a.mjs', true],
    ['extglob-escaped-pipe-literal', {
      'd/index.mjs': 'export const x = 1;\n',
      'd/a|b.mjs': 'export const y = 1;\n',
    }, { files: ['d/index.mjs', 'd/@(a\\|b|c).mjs'] }, 'd/a|b.mjs', false],
    ['extglob-nested-neg', {
      'd/index.mjs': 'export const x = 1;\n',
      'd/b.mjs': 'export const y = 1;\n',
    }, { files: ['d/index.mjs', 'd/@(a|!(b)).mjs'] }, 'd/b.mjs', false],
    ['extglob-nested-neg-other', {
      'd/index.mjs': 'export const x = 1;\n',
      'd/c.mjs': 'export const y = 1;\n',
    }, { files: ['d/index.mjs', 'd/@(a|!(b)).mjs'] }, 'd/c.mjs', true],
    ['magic-file-brace-a', {
      'd/index.mjs': 'export const x = 1;\n',
      'd/{a,b}.mjs': 'export const lit = 1;\n',
      'd/a.mjs': 'export const y = 1;\n',
      'd/b.mjs': 'export const z = 1;\n',
    }, { files: ['d/{a,b}.mjs'] }, 'd/a.mjs', true],
    ['defaults-CVS', {
      'src/index.mjs': 'export const x = 1;\n',
      'CVS/legacy.mjs': 'export const y = 1;\n',
    }, { files: ['src', 'CVS'] }, 'CVS/legacy.mjs', true],
    ['defaults-build', {
      'src/index.mjs': 'export const x = 1;\n',
      'build/config.gypi': 'export const y = 1;\n',
    }, { files: ['src', 'build'] }, 'build/config.gypi', true],
    ['defaults-archived', {
      'src/index.mjs': 'export const x = 1;\n',
      'archived-packages/x.mjs': 'export const y = 1;\n',
    }, { files: ['src', 'archived-packages'] }, 'archived-packages/x.mjs', true],
  ]) {
    await withFixture({
      'package.json': `${JSON.stringify({
        name: 'fixture',
        exports: { '.': `./${target}` },
        ...pkg,
      })}\n`,
      ...fixture,
    }, async (root) => {
      const result = runBuild({ root });
      assert.equal(result.ok, expectedOk, `${name}: ${JSON.stringify(result.findings)}`);
    });
  }
  await withFixture({
    'package.json': `${JSON.stringify({
      name: 'fixture',
      exports: { '.': './z.mjs' },
      files: ['d/{a,b}.mjs'],
    })}\n`,
    'z.mjs': "import './d/{a,b}.mjs';\n",
    'd/{a,b}.mjs': 'export const x = 1;\n',
    'd/a.mjs': 'export const y = 1;\n',
    'd/b.mjs': 'export const z = 1;\n',
  }, async (root) => {
    const result = runBuild({ root });
    assert.equal(result.ok, false, JSON.stringify(result.findings));
    assert.ok(result.findings.some((finding) => finding.code === 'BUILD_IMPORT_NOT_PACKED'));
    assert.ok(result.findings.some((finding) => finding.code === 'BUILD_ENTRY_NOT_PACKED'));
  });
});

test('typecheck-gate follows symlinked source files', async () => {
  await withFixture({
    'src/ok.mjs': 'export const ok = 1;\n',
    'node_modules/outside-bad.mjs': 'export const = 1;\n',
  }, async (root) => {
    fs.symlinkSync(
      path.join(root, 'node_modules', 'outside-bad.mjs'),
      path.join(root, 'src', 'linked.mjs'),
    );
    const result = await runTypecheck({ root });
    assert.equal(result.ok, false, JSON.stringify(result.findings));
    assert.deepEqual(
      result.findings.map((finding) => `${finding.code}:${finding.path}`),
      ['TYPECHECK_PARSE_FAILED:src/linked.mjs'],
    );
  });
});

test('typecheck-gate fails closed when a source directory cannot be read', async () => {
  await withFixture({
    'src/ok.mjs': 'export const ok = 1;\n',
    'src/locked/bad.mjs': 'export const hidden = 2;\n',
  }, async (root) => {
    const locked = path.join(root, 'src', 'locked');
    fs.chmodSync(locked, 0o000);
    try {
      const result = await runTypecheck({ root });
      assert.equal(result.ok, false);
      assert.deepEqual(codesFor(result), ['TYPECHECK_READ_FAILED']);
      assert.equal(result.findings[0].path, 'src/locked');
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});
