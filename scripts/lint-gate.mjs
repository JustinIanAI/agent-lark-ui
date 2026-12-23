#!/usr/bin/env node
/**
 * Lint gate for agent-lark-ui (Step 0 bootstrap).
 *
 * Zero-dependency source hygiene over the shipped code, tests, scripts and
 * documentation: line endings, indentation, trailing whitespace, raw conflict
 * markers, stray debug statements, focused tests (`.only(` / `only: true`)
 * and JSON syntax. Code-level rules are token-based so comments, strings,
 * regex literals and template text never produce false positives or hide
 * real statements. Findings fail closed with exit 1.
 *
 * Zero-dependency; imports only Node builtins.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
  'LINT_CRLF',
  'LINT_TAB_INDENT',
  'LINT_TRAILING_WHITESPACE',
  'LINT_CONFLICT_MARKER',
  'LINT_DEBUGGER',
  'LINT_FOCUSED_TEST',
  'LINT_JSON_INVALID',
  'LINT_NO_FILES',
]);

const SCAN_DIRS = ['bin', 'src', 'scripts', 'test', 'docs', 'skills', 'examples'];
const ROOT_FILES = ['package.json', 'package-lock.json', 'loopx-workflow.config.json', 'README.md', 'CHANGELOG.md', '.env.example'];
const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']);
const TEXT_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.example']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.runtime', '.loopx']);
const CONFLICT_RE = /^(?:<{7}|>{7}|={7})(?:\s|$)/;
const DEBUG_TOKEN = ['debug', 'ger'].join('');
const TEST_CALLEES = new Set(['test', 'describe', 'it', 'suite']);
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const REGEX_AFTER_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
  'default',
  'extends',
  'break',
  'continue',
  'debugger',
]);
const REGEX_AFTER_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '?',
  '&',
  '|',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
  '=>',
  '/',
  '...',
  '${',
]);
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_PART_RE = /[A-Za-z0-9_$]/;
const NUMBER_RE = /[0-9]/;

function walk(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function listFiles(root) {
  const files = [];
  for (const dir of SCAN_DIRS) walk(path.join(root, dir), files);
  for (const name of ROOT_FILES) {
    const full = path.join(root, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) files.push(full);
  }
  return [...new Set(files)]
    .filter((abs) => {
      const base = path.basename(abs);
      if (base === '.env.example') return true;
      return TEXT_EXTENSIONS.has(path.extname(base));
    })
    .map((abs) => path.relative(root, abs).split(path.sep).join('/'))
    .sort();
}

function decodeEscape(text, index) {
  let i = index + 1;
  if (i >= text.length) return { decoded: '', next: i, newlines: 0 };
  const ch = text[i];
  if (ch === '\n') return { decoded: '', next: i + 1, newlines: 1 };
  if (ch === '\r') {
    if (text[i + 1] === '\n') return { decoded: '', next: i + 2, newlines: 1 };
    return { decoded: '', next: i + 1, newlines: 1 };
  }
  const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
  if (Object.prototype.hasOwnProperty.call(simple, ch)) {
    return { decoded: simple[ch], next: i + 1, newlines: 0 };
  }
  if (ch === 'x') {
    const hex = text.slice(i + 1, i + 3);
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      return { decoded: String.fromCharCode(parseInt(hex, 16)), next: i + 3, newlines: 0 };
    }
  }
  if (ch === 'u') {
    if (text[i + 1] === '{') {
      const close = text.indexOf('}', i + 2);
      if (close !== -1) {
        const hex = text.slice(i + 2, close);
        const code = parseInt(hex, 16);
        if (/^[0-9A-Fa-f]+$/.test(hex) && code <= 0x10ffff) {
          return { decoded: String.fromCodePoint(code), next: close + 1, newlines: 0 };
        }
      }
    } else {
      const hex = text.slice(i + 1, i + 5);
      if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
        return { decoded: String.fromCharCode(parseInt(hex, 16)), next: i + 5, newlines: 0 };
      }
    }
  }
  if (/[1-7]/.test(ch)) {
    let j = i;
    let oct = '';
    while (j < text.length && oct.length < 3 && /[0-7]/.test(text[j])) {
      oct += text[j];
      j += 1;
    }
    const code = parseInt(oct, 8);
    if (code <= 255) return { decoded: String.fromCharCode(code), next: j, newlines: 0 };
  }
  return { decoded: ch, next: i + 1, newlines: 0 };
}

function readIdentifierEscape(text, index) {
  if (text[index] !== '\\' || text[index + 1] !== 'u') return null;
  if (text[index + 2] === '{') {
    const close = text.indexOf('}', index + 3);
    if (close === -1) return null;
    const hex = text.slice(index + 3, close);
    if (!/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const code = parseInt(hex, 16);
    if (!Number.isFinite(code) || code > 0x10ffff) return null;
    return { value: String.fromCodePoint(code), next: close + 1 };
  }
  const hex = text.slice(index + 2, index + 6);
  if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
  return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 6 };
}

function isPropertyAccessAt(tokens, index) {
  const before = tokens[index - 1];
  return before?.type === 'punct' && (before.value === '.' || before.value === '#');
}

function isStatementColon(tokens, colonIndex, braceKinds) {
  const container = braceKinds[braceKinds.length - 1]?.kind;
  if (container === 'object') return false;
  let depth = 0;
  let pendingColons = 0;
  for (let i = colonIndex - 1; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token.type === 'punct') {
      if (token.value === ')' || token.value === ']' || token.value === '}') {
        depth += 1;
        continue;
      }
      if (token.value === '(' || token.value === '[' || token.value === '{') {
        if (depth > 0) {
          depth -= 1;
          continue;
        }
        break;
      }
      if (depth > 0) continue;
      if (token.value === ';') break;
      if (token.value === ':') {
        pendingColons += 1;
        continue;
      }
      if (token.value === '?') {
        const prev = tokens[i - 1];
        if (token.adjacentNext === '.') continue;
        if (token.adjacentNext === '?' || (prev?.type === 'punct' && prev.value === '?' && prev.adjacentNext === '?')) continue;
        if (pendingColons > 0) pendingColons -= 1;
        else return false;
      }
      continue;
    }
    if (depth > 0) continue;
    if (
      token.type === 'ident'
      && !isPropertyAccessAt(tokens, i)
      && (token.value === 'case' || token.value === 'default')
    ) {
      return true;
    }
  }
  const before = tokens[colonIndex - 1];
  if (before?.type === 'ident') {
    const prev = tokens[colonIndex - 2];
    if (!prev) return true;
    if (prev.type === 'punct' && ['{', '}', ';', ':'].includes(prev.value)) return true;
    if (prev.type === 'punct' && prev.value === ')' && prev.closesControl) return true;
    if (prev.type === 'ident' && ['else', 'do'].includes(prev.value)) return true;
    if (typeof before.line === 'number' && typeof prev.line === 'number' && before.line > prev.line) return true;
  }
  return false;
}

const STATEMENT_CONTINUATION_KEYWORDS = new Set([
  'extends', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'case', 'with',
]);

function isStatementBoundaryBefore(tokens, index, braceKinds, isModule = true) {
  const current = tokens[index];
  let i = index - 1;
  while (
    i >= 0
    && tokens[i].type === 'ident'
    && ['export', 'default', 'async'].includes(tokens[i].value)
    && tokens[i].line === current.line
  ) {
    i -= 1;
  }
  if (i < 0) return true;
  const prev = tokens[i];
  if (prev.type === 'punct') {
    if (prev.value === ';' || prev.value === '{' || prev.value === '}') return true;
    if (prev.value === ':' && isStatementColon(tokens, i, braceKinds)) return true;
  }
  const endish =
    ['ident', 'number', 'string', 'template', 'regex'].includes(prev.type)
    || (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'));
  if (!endish || !(current.line > prev.line)) return false;
  if (prev.type === 'ident' && !isPropertyAccessAt(tokens, i)) {
    if (prev.value === 'of') {
      if (prev.forOf) return false;
    } else if (prev.value === 'await') {
      if (isModule) return false;
    } else if (STATEMENT_CONTINUATION_KEYWORDS.has(prev.value)) {
      return false;
    }
  }
  return true;
}

function findClassKeyword(tokens, endIndex) {
  let parenDepth = 0;
  for (let i = endIndex; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token.type === 'punct') {
      if (token.value === ')' || token.value === ']') {
        parenDepth += 1;
        continue;
      }
      if (token.value === '(' || token.value === '[') {
        if (parenDepth > 0) parenDepth -= 1;
        else return null;
        continue;
      }
      if (parenDepth === 0 && [';', '{', '}', '=', ',', ':'].includes(token.value)) return null;
      continue;
    }
    if (
      parenDepth === 0
      && token.type === 'ident'
      && token.value === 'class'
      && !isPropertyAccessAt(tokens, i)
    ) {
      const after = tokens[i + 1];
      if (!after) return token;
      if (after.type === 'punct') return after.value === '{' ? token : null;
      if (after.type === 'ident') {
        if (after.value === 'extends' && !isPropertyAccessAt(tokens, i + 1)) return token;
        const afterName = tokens[i + 2];
        if (!afterName) return token;
        if (afterName.type === 'punct' && afterName.value === '{') return token;
        if (afterName.type === 'ident' && afterName.value === 'extends'
            && !isPropertyAccessAt(tokens, i + 2)) {
          return token;
        }
        return null;
      }
      return null;
    }
  }
  return null;
}

function findFunctionKeywordForParen(tokens, openIndex) {
  if (openIndex <= 0) return null;
  const before = tokens[openIndex - 1];
  if (before?.type !== 'ident') {
    if (before?.type === 'punct' && before.value === '*') {
      const fn = tokens[openIndex - 2];
      if (fn?.type === 'ident' && fn.value === 'function' && !isPropertyAccessAt(tokens, openIndex - 2)) return fn;
    }
    return null;
  }
  if (before.value === 'function' && !isPropertyAccessAt(tokens, openIndex - 1)) {
    const prev = tokens[openIndex - 2];
    const isMethodName =
      !prev
      || (prev.type === 'punct' && ['{', ',', ';', '}'].includes(prev.value))
      || (prev.type === 'ident' && ['static', 'get', 'set'].includes(prev.value));
    return isMethodName ? null : before;
  }
  const beforeName = tokens[openIndex - 2];
  if (beforeName?.type === 'ident' && beforeName.value === 'function' && !isPropertyAccessAt(tokens, openIndex - 2)) {
    return beforeName;
  }
  if (beforeName?.type === 'punct' && beforeName.value === '*') {
    const fn = tokens[openIndex - 3];
    if (fn?.type === 'ident' && fn.value === 'function' && !isPropertyAccessAt(tokens, openIndex - 3)) return fn;
  }
  return null;
}

function classFrame(tokens, klass) {
  return {
    kind: klass.declaration ? 'class-decl' : 'class-expr',
    ownerIndex: tokens.lastIndexOf(klass),
  };
}

function functionFrame(tokens, fn) {
  return {
    kind: fn.declaration ? 'block' : 'fn-expr',
    ownerIndex: fn.declaration ? null : tokens.lastIndexOf(fn),
  };
}

function classHeritageFrame(tokens, closeIndex) {
  const close = tokens[closeIndex];
  if (!close || close.type !== 'punct' || close.value !== '}') return null;
  let extendsIndex = -1;
  if (close.braceKind === 'class-expr' || close.braceKind === 'fn-expr') {
    if (!Number.isInteger(close.braceOwnerIndex)) return null;
    let ownerIndex = close.braceOwnerIndex;
    if (close.braceKind === 'fn-expr') {
      const beforeOwner = tokens[ownerIndex - 1];
      if (
        beforeOwner?.type === 'ident'
        && beforeOwner.value === 'async'
        && !isPropertyAccessAt(tokens, ownerIndex - 1)
      ) {
        ownerIndex -= 1;
      }
    }
    extendsIndex = ownerIndex - 1;
  } else if (close.braceKind === 'object') {
    if (!Number.isInteger(close.braceOpenIndex)) return null;
    extendsIndex = close.braceOpenIndex - 1;
  } else {
    return null;
  }
  const ext = tokens[extendsIndex];
  if (!(ext?.type === 'ident' && ext.value === 'extends' && !isPropertyAccessAt(tokens, extendsIndex))) {
    return null;
  }
  let classIndex = extendsIndex - 1;
  if (tokens[classIndex]?.type === 'ident' && tokens[classIndex].value !== 'class') {
    classIndex -= 1;
  }
  const klass = tokens[classIndex];
  if (klass?.type === 'ident' && klass.value === 'class' && !isPropertyAccessAt(tokens, classIndex)) {
    return klass;
  }
  return null;
}

function expressionCanEndBeforeBlock(tokens, index) {
  const token = tokens[index];
  if (!token) return false;
  if (token.type === 'ident') {
    if (isPropertyAccessAt(tokens, index)) return true;
    return ![
      'default',
      'import',
      'export',
      'function',
      'class',
      'extends',
      'typeof',
      'void',
      'delete',
      'new',
      'in',
      'instanceof',
      'await',
      'case',
      'with',
    ].includes(token.value);
  }
  return ['number', 'string', 'template', 'regex'].includes(token.type);
}

function braceKindFor(tokens, braceKinds, line, parenKinds) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return { kind: 'block', ownerIndex: null };
  const container = braceKinds[braceKinds.length - 1]?.kind;
  const inExpressionContainer = ['object', 'class-decl', 'class-expr', 'module'].includes(container);
  const atStatementLevel = (parenKinds?.length ?? 0) === 0 && !inExpressionContainer;
  const lineBreak = typeof prev.line === 'number' && typeof line === 'number' && line > prev.line;
  const blockFrame = { kind: 'block', ownerIndex: null };
  const objectFrame = { kind: 'object', ownerIndex: null };
  if (prev.type === 'punct') {
    if (prev.value === '=>') return blockFrame;
    if (prev.value === ')') {
      if (prev.closesControl) return blockFrame;
      const fn = findFunctionKeywordForParen(tokens, prev.openIndex);
      if (fn) return functionFrame(tokens, fn);
      const klass = findClassKeyword(tokens, tokens.length - 1);
      if (klass) return classFrame(tokens, klass);
      if (atStatementLevel && lineBreak) return blockFrame;
      return { kind: 'fn-expr', ownerIndex: null };
    }
    if (prev.value === ';' || prev.value === '{') return blockFrame;
    if (prev.value === '}') {
      const klass = classHeritageFrame(tokens, tokens.length - 1);
      if (klass) return classFrame(tokens, klass);
      return blockFrame;
    }
    if (prev.value === ':' && isStatementColon(tokens, tokens.length - 1, braceKinds)) return blockFrame;
    if (prev.value === ']') {
      const klass = findClassKeyword(tokens, tokens.length - 1);
      if (klass) return classFrame(tokens, klass);
      if (atStatementLevel && lineBreak) return blockFrame;
      return objectFrame;
    }
    if ((prev.value === '++' || prev.value === '--') && atStatementLevel && lineBreak) return blockFrame;
    return objectFrame;
  }
  if (prev.type === 'ident') {
    if (!isPropertyAccessAt(tokens, tokens.length - 1)) {
      if (['else', 'do', 'try', 'finally', 'catch', 'static'].includes(prev.value)) return blockFrame;
      if (prev.value === 'class') return classFrame(tokens, prev);
    }
    const klass = findClassKeyword(tokens, tokens.length - 1);
    if (klass) return classFrame(tokens, klass);
    if (atStatementLevel && lineBreak && expressionCanEndBeforeBlock(tokens, tokens.length - 1)) return blockFrame;
    return objectFrame;
  }
  const klass = findClassKeyword(tokens, tokens.length - 1);
  if (klass) return classFrame(tokens, klass);
  if (atStatementLevel && lineBreak && ['number', 'string', 'template', 'regex'].includes(prev.type)) {
    return blockFrame;
  }
  return objectFrame;
}

function isRegexStart(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === 'ident') {
    if (isPropertyAccessAt(tokens, tokens.length - 1)) return false;
    if (prev.value === 'of') return Boolean(prev.forOf);
    return REGEX_AFTER_KEYWORDS.has(prev.value);
  }
  if (prev.type === 'string') return Boolean(prev.moduleSpecifier);
  if (prev.type === 'punct') {
    if (prev.value === ')') return Boolean(prev.closesControl);
    if (prev.value === '}') return Boolean(prev.closesBlock || prev.moduleClauseEnd);
    if (prev.value === '--' || prev.value === '++') {
      const before = tokens[tokens.length - 2];
      if (!before) return false;
      if (['ident', 'number', 'string', 'template', 'regex'].includes(before.type)) return false;
      return !(before.type === 'punct' && (before.value === ')' || before.value === ']'));
    }
    return REGEX_AFTER_PUNCT.has(prev.value);
  }
  return false;
}

function isModuleClauseBrace(tokens, braceIndex) {
  const prevIndex = braceIndex - 1;
  const prev = tokens[prevIndex];
  if (prev?.type === 'ident' && !isPropertyAccessAt(tokens, prevIndex)) {
    if (prev.value === 'import' || prev.value === 'export') return true;
  }
  if (prev?.type === 'punct' && prev.value === ',') {
    for (let i = prevIndex - 1; i >= 0; i -= 1) {
      const token = tokens[i];
      if (token.type === 'ident') {
        if (isPropertyAccessAt(tokens, i)) return false;
        if (token.value === 'import') return true;
        if (token.value === 'from' || token.value === 'as' || token.value === 'export') return false;
        continue;
      }
      if (token.type === 'punct' && token.value === ',') continue;
      return false;
    }
  }
  return false;
}

function closesModuleDeclaration(tokens, closeIndex) {
  let depth = 0;
  let openIndex = -1;
  for (let i = closeIndex; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token.type !== 'punct') continue;
    if (token.value === '}') depth += 1;
    else if (token.value === '{') {
      depth -= 1;
      if (depth === 0) {
        openIndex = i;
        break;
      }
    }
  }
  if (openIndex < 0) return false;
  if (isModuleClauseBrace(tokens, openIndex)) return true;
  const beforeOpen = tokens[openIndex - 1];
  if (beforeOpen?.type === 'ident' && !isPropertyAccessAt(tokens, openIndex - 1)) {
    if (beforeOpen.value === 'with' || beforeOpen.value === 'assert') {
      const specifier = tokens[openIndex - 2];
      if (specifier?.type === 'string' && specifier.moduleSpecifier) return true;
    }
  }
  return false;
}

function findNamedClauseOpen(tokens, closeIndex) {
  if (!(tokens[closeIndex]?.type === 'punct' && tokens[closeIndex].value === '}')) return -1;
  for (let i = closeIndex - 1; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token.type === 'punct') {
      if (token.value === '{') return i;
      if (token.value === ',') continue;
      return -1;
    }
    if (token.type === 'ident' || token.type === 'string') continue;
    return -1;
  }
  return -1;
}

function isFromClauseAt(tokens, fromIndex) {
  const from = tokens[fromIndex];
  if (!(from?.type === 'ident' && from.value === 'from' && !isPropertyAccessAt(tokens, fromIndex))) {
    return false;
  }
  const i = fromIndex - 1;
  const prev = tokens[i];
  if (!prev) return false;
  if (prev.type === 'punct' && prev.value === '}') {
    const open = findNamedClauseOpen(tokens, i);
    if (open < 0) return false;
    const head = tokens[open - 1];
    if (head?.type === 'ident' && (head.value === 'export' || head.value === 'import')
        && !isPropertyAccessAt(tokens, open - 1)) {
      return true;
    }
    if (head?.type === 'punct' && head.value === ',') {
      const defaultBinding = tokens[open - 2];
      const imp = tokens[open - 3];
      return Boolean(
        defaultBinding?.type === 'ident'
        && !isPropertyAccessAt(tokens, open - 2)
        && imp?.type === 'ident' && imp.value === 'import' && !isPropertyAccessAt(tokens, open - 3),
      );
    }
    return false;
  }
  if (prev.type === 'punct' && prev.value === '*') {
    const head = tokens[i - 1];
    return Boolean(
      head?.type === 'ident' && head.value === 'export' && !isPropertyAccessAt(tokens, i - 1),
    );
  }
  if (prev.type === 'ident' || prev.type === 'string') {
    const asToken = tokens[i - 1];
    if (asToken?.type === 'ident' && asToken.value === 'as' && !isPropertyAccessAt(tokens, i - 1)) {
      const star = tokens[i - 2];
      if (star?.type === 'punct' && star.value === '*') {
        const head = tokens[i - 3];
        if (head?.type === 'ident' && (head.value === 'export' || head.value === 'import')
            && !isPropertyAccessAt(tokens, i - 3)) {
          return true;
        }
        const comma = tokens[i - 3];
        const defaultBinding = tokens[i - 4];
        const imp = tokens[i - 5];
        if (comma?.type === 'punct' && comma.value === ','
            && defaultBinding?.type === 'ident' && !isPropertyAccessAt(tokens, i - 4)
            && imp?.type === 'ident' && imp.value === 'import' && !isPropertyAccessAt(tokens, i - 5)) {
          return true;
        }
      }
    }
    if (prev.type === 'ident' && !isPropertyAccessAt(tokens, i)) {
      const head = tokens[i - 1];
      if (head?.type === 'ident' && head.value === 'import' && !isPropertyAccessAt(tokens, i - 1)) {
        return true;
      }
    }
    return false;
  }
  return false;
}

function isModuleSpecifierString(tokens) {
  const prevIndex = tokens.length - 1;
  const prev = tokens[prevIndex];
  if (prev?.type !== 'ident' || isPropertyAccessAt(tokens, prevIndex)) return false;
  if (prev.value === 'import') return true;
  if (prev.value !== 'from') return false;
  return isFromClauseAt(tokens, prevIndex);
}

function pushIdentifier(tokens, value, line, braceKinds, parenKinds, isModule = true) {
  const token = { type: 'ident', value, line };
  tokens.push(token);
  if (value === 'function' || value === 'class') {
    token.declaration = isStatementBoundaryBefore(tokens, tokens.length - 1, braceKinds, isModule);
  }
  if (value === 'of') {
    const topParen = parenKinds[parenKinds.length - 1];
    const before = tokens[tokens.length - 2];
    const beforeIndex = tokens.length - 2;
    const isBinding = before?.type === 'ident' && ['const', 'let', 'var'].includes(before.value);
    const beforeIsKeyword = before?.type === 'ident'
      && !isPropertyAccessAt(tokens, beforeIndex)
      && REGEX_AFTER_KEYWORDS.has(before.value);
    const lvalueEnd = Boolean(
      (before?.type === 'ident' && !beforeIsKeyword)
      || (before?.type === 'punct' && [']', ')', '}'].includes(before.value)),
    );
    token.forOf = Boolean(
      topParen?.isControl
      && topParen.keyword === 'for'
      && !topParen.sawOfSeparator
      && lvalueEnd
      && !isBinding
      && !isPropertyAccessAt(tokens, tokens.length - 1),
    );
    if (token.forOf) topParen.sawOfSeparator = true;
  }
  return token;
}

function pushParen(tokens, parenKinds, line) {
  const prevIndex = tokens.length - 1;
  const prev = tokens[prevIndex];
  let isControl = false;
  let keyword = null;
  if (prev?.type === 'ident' && !isPropertyAccessAt(tokens, prevIndex)) {
    if (CONTROL_KEYWORDS.has(prev.value)) {
      isControl = true;
      keyword = prev.value;
    } else if (prev.value === 'await' && prevIndex > 0) {
      const before = tokens[prevIndex - 1];
      if (before?.type === 'ident' && before.value === 'for' && !isPropertyAccessAt(tokens, prevIndex - 1)) {
        isControl = true;
        keyword = 'for';
      }
    }
  }
  parenKinds.push({ isControl, keyword, openIndex: tokens.length });
  tokens.push({ type: 'punct', value: '(', line });
}

function pushOpenBrace(tokens, braceKinds, line, parenKinds) {
  const frame = braceKindFor(tokens, braceKinds, line, parenKinds);
  braceKinds.push({
    kind: frame.kind,
    ownerIndex: frame.ownerIndex,
    openIndex: tokens.length,
  });
  tokens.push({ type: 'punct', value: '{', line, braceKind: frame.kind });
}

function pushCloseBrace(tokens, braceKinds, line) {
  const frame = braceKinds.pop();
  const kind = frame?.kind ?? 'object';
  const token = {
    type: 'punct',
    value: '}',
    line,
    braceKind: kind,
    closesBlock: kind === 'block' || kind === 'class-decl',
    braceOwnerIndex: frame?.ownerIndex ?? null,
    braceOpenIndex: frame?.openIndex ?? null,
  };
  tokens.push(token);
  if (kind === 'object' && closesModuleDeclaration(tokens, tokens.length - 1)) {
    token.moduleClauseEnd = true;
  }
}

/**
 * Tokenize code with line numbers, skipping comments, regex literals and
 * template text while scanning `${}` interpolations as code.
 */
function tokenize(text, isModule = true) {
  const tokens = [];
  const frames = [];
  const parenKinds = [];
  const braceKinds = [];
  let index = 0;
  let line = 1;
  while (index < text.length) {
    const frame = frames[frames.length - 1];
    if (frame && frame.kind === 'template') {
      const ch = text[index];
      if (ch === '\\') {
        const esc = decodeEscape(text, index);
        frame.value += esc.decoded;
        line += esc.newlines;
        index = esc.next;
        continue;
      }
      if (ch === '`') {
        frames.pop();
        tokens.push({
          type: 'template',
          value: frame.hasInterpolation ? '' : frame.value,
          hasInterpolation: frame.hasInterpolation,
          line: frame.startLine,
        });
        index += 1;
        continue;
      }
      if (ch === '$' && text[index + 1] === '{') {
        frame.hasInterpolation = true;
        frames.push({ kind: 'interp', braces: 0 });
        tokens.push({ type: 'punct', value: '${', line });
        index += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      frame.value += ch;
      index += 1;
      continue;
    }
    const ch = text[index];
    const next = text[index + 1];
    if (/\s/.test(ch)) {
      if (ch === '\n') line += 1;
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      index += 2;
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] === '\n') line += 1;
        index += 1;
      }
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let value = '';
      index += 1;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
          const esc = decodeEscape(text, index);
          value += esc.decoded;
          line += esc.newlines;
          index = esc.next;
          continue;
        }
        if (char === quote) {
          index += 1;
          break;
        }
        if (char === '\n') break;
        value += char;
        index += 1;
      }
      tokens.push({
        type: 'string',
        value,
        line: startLine,
        moduleSpecifier: isModuleSpecifierString(tokens),
      });
      continue;
    }
    if (ch === '`') {
      frames.push({ kind: 'template', value: '', hasInterpolation: false, startLine: line });
      index += 1;
      continue;
    }
    if (ch === '/' && isRegexStart(tokens)) {
      const startLine = line;
      index += 1;
      let inClass = false;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
          if (index + 1 < text.length && text[index + 1] === '\n') line += 1;
          index += 2;
          continue;
        }
        if (char === '[') inClass = true;
        else if (char === ']') inClass = false;
        else if (char === '/' && !inClass) {
          index += 1;
          break;
        } else if (char === '\n') {
          break;
        }
        index += 1;
      }
      while (index < text.length && /[A-Za-z]/.test(text[index])) index += 1;
      tokens.push({ type: 'regex', value: '', line: startLine });
      continue;
    }
    const firstEscape = ch === '\\' ? readIdentifierEscape(text, index) : null;
    if (IDENT_START_RE.test(ch) || firstEscape) {
      let end;
      let value;
      if (firstEscape) {
        end = firstEscape.next;
        value = firstEscape.value;
      } else {
        end = index + 1;
        value = ch;
      }
      while (end < text.length) {
        if (IDENT_PART_RE.test(text[end])) {
          value += text[end];
          end += 1;
          continue;
        }
        if (text[end] === '\\') {
          const esc = readIdentifierEscape(text, end);
          if (esc) {
            value += esc.value;
            end = esc.next;
            continue;
          }
        }
        break;
      }
      pushIdentifier(tokens, value, line, braceKinds, parenKinds, isModule);
      index = end;
      continue;
    }
    if (NUMBER_RE.test(ch)) {
      let end = index + 1;
      while (end < text.length && /[0-9A-Za-z._]/.test(text[end])) end += 1;
      tokens.push({ type: 'number', value: text.slice(index, end), line });
      index = end;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      tokens.push({ type: 'punct', value: ch + next, line });
      index += 2;
      continue;
    }
    if (ch === '=' && next === '>') {
      tokens.push({ type: 'punct', value: '=>', line });
      index += 2;
      continue;
    }
    if (ch === '.' && next === '.' && text[index + 2] === '.') {
      tokens.push({ type: 'punct', value: '...', line });
      index += 3;
      continue;
    }
    if (ch === '(') {
      pushParen(tokens, parenKinds, line);
      index += 1;
      continue;
    }
    if (ch === ')') {
      const info = parenKinds.pop();
      tokens.push({
        type: 'punct',
        value: ')',
        line,
        closesControl: info?.isControl ?? false,
        openIndex: info?.openIndex,
      });
      index += 1;
      continue;
    }
    if (ch === '{' && frame?.kind === 'interp') {
      frame.braces += 1;
      pushOpenBrace(tokens, braceKinds, line, parenKinds);
      index += 1;
      continue;
    }
    if (ch === '}' && frame?.kind === 'interp') {
      index += 1;
      if (frame.braces === 0) {
        frames.pop();
      } else {
        frame.braces -= 1;
        pushCloseBrace(tokens, braceKinds, line);
      }
      continue;
    }
    if (ch === '{') {
      pushOpenBrace(tokens, braceKinds, line, parenKinds);
      index += 1;
      continue;
    }
    if (ch === '}') {
      pushCloseBrace(tokens, braceKinds, line);
      index += 1;
      continue;
    }
    const punct = { type: 'punct', value: ch, line };
    if (ch === '?') {
      const after = text[index + 1] ?? '';
      punct.adjacentNext = after === '.' && /[0-9]/.test(text[index + 2] ?? '') ? '' : after;
    }
    tokens.push(punct);
    index += 1;
  }
  return tokens;
}

function matchBrackets(tokens) {
  const matches = new Map();
  const stack = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'punct') continue;
    if (token.value === '(' || token.value === '[' || token.value === '{') {
      stack.push(index);
    } else if (token.value === ')' || token.value === ']' || token.value === '}') {
      const open = stack.pop();
      if (open !== undefined) {
        matches.set(open, index);
        matches.set(index, open);
      }
    }
  }
  return matches;
}

function staticStringValue(token) {
  if (!token) return null;
  if (token.type === 'string') return token.value;
  if (token.type === 'template' && !token.hasInterpolation) return token.value;
  return null;
}

function staticLiteralTokenWithGrouping(tokens, matches, start, end) {
  let s = start;
  let e = end;
  while (s < e) {
    if (tokens[s]?.type === 'punct' && tokens[s].value === '(') {
      const close = matches.get(s);
      if (close === e - 1) {
        s += 1;
        e -= 1;
        continue;
      }
    }
    break;
  }
  if (e - s !== 1) return null;
  return staticStringValue(tokens[s]) === null ? null : tokens[s];
}

function isCallStartAt(tokens, index) {
  const token = tokens[index];
  if (token?.type === 'punct' && token.value === '(') return true;
  return Boolean(
    token?.type === 'punct'
      && token.value === '?'
      && tokens[index + 1]?.type === 'punct'
      && tokens[index + 1].value === '.'
      && tokens[index + 2]?.type === 'punct'
      && tokens[index + 2].value === '(',
  );
}

function isDebuggerStatement(tokens, index, braceStack) {
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  if (prev?.type === 'punct' && (prev.value === '.' || prev.value === '#')) return false;
  if (prev?.type === 'ident' && prev.value === 'as') return false;
  if (next?.type === 'punct' && (next.value === ':' || next.value === '=')) return false;
  if (next?.type === 'ident' && next.value === 'as') return false;
  const container = braceStack[braceStack.length - 1];
  if (container === 'class-decl' || container === 'class-expr' || container === 'module') return false;
  if (next?.type === 'punct' && next.value === '(' && container === 'object') {
    return false;
  }
  return true;
}

function checkPropertyEntry(tokens, matches, start, end, flag) {
  if (start >= end) return;
  const first = tokens[start];
  let keyToken;
  let keyValue;
  let keyEnd;
  if (first.type === 'ident') {
    keyToken = first;
    keyValue = first.value;
    keyEnd = start;
  } else if (first.type === 'string' || first.type === 'template') {
    keyToken = first;
    keyValue = staticStringValue(first);
    keyEnd = start;
  } else if (first.type === 'punct' && first.value === '[') {
    const close = matches.get(start);
    if (close === undefined || close >= end) return;
    const inner = staticLiteralTokenWithGrouping(tokens, matches, start + 1, close);
    if (!inner) return;
    keyValue = staticStringValue(inner);
    keyToken = inner;
    keyEnd = close;
  } else {
    return;
  }
  if (keyValue !== 'only') return;
  if (!(tokens[keyEnd + 1]?.type === 'punct' && tokens[keyEnd + 1].value === ':')) return;
  let vs = keyEnd + 2;
  let ve = end;
  while (vs < ve) {
    if (tokens[vs]?.type === 'punct' && tokens[vs].value === '(') {
      const close = matches.get(vs);
      if (close === ve - 1) {
        vs += 1;
        ve -= 1;
        continue;
      }
    }
    break;
  }
  if (ve - vs !== 1) return;
  if (tokens[vs]?.type === 'ident' && tokens[vs].value === 'true') flag(keyToken);
}

function inspectOptionsObject(tokens, matches, open, close, flag) {
  let i = open + 1;
  while (i < close) {
    if (tokens[i]?.type === 'punct' && tokens[i].value === ',') {
      i += 1;
      continue;
    }
    let j = i;
    while (j < close) {
      const t = tokens[j];
      if (t.type === 'punct') {
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          const m = matches.get(j);
          if (m !== undefined && m < close) {
            j = m + 1;
            continue;
          }
        }
        if (t.value === ',') break;
      }
      j += 1;
    }
    checkPropertyEntry(tokens, matches, i, j, flag);
    i = j + 1;
  }
}

function checkOptionsArgument(tokens, matches, start, end, flag) {
  let s = start;
  let e = end;
  while (s < e) {
    if (tokens[s]?.type === 'punct' && tokens[s].value === '(') {
      const close = matches.get(s);
      if (close === e - 1) {
        s += 1;
        e -= 1;
        continue;
      }
    }
    break;
  }
  if (s >= e) return;
  if (!(tokens[s]?.type === 'punct' && tokens[s].value === '{')) return;
  const closeBrace = matches.get(s);
  if (closeBrace !== e - 1) return;
  inspectOptionsObject(tokens, matches, s, closeBrace, flag);
}

function scanTestCallArguments(tokens, matches, open, flag) {
  const close = matches.get(open);
  if (close === undefined) return;
  let argStart = open + 1;
  let pos = open + 1;
  while (pos <= close) {
    const atEnd = pos === close;
    const atComma = tokens[pos]?.type === 'punct' && tokens[pos].value === ',';
    if (atEnd || atComma) {
      checkOptionsArgument(tokens, matches, argStart, pos, flag);
      if (atEnd) break;
      argStart = pos + 1;
      pos += 1;
      continue;
    }
    const t = tokens[pos];
    if (t?.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
      const m = matches.get(pos);
      if (m !== undefined && m < close) {
        pos = m + 1;
        continue;
      }
    }
    pos += 1;
  }
}

const GROUPING_AFTER_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'instanceof',
  'of', 'new', 'await', 'yield', 'else', 'do', 'export', 'default', 'extends',
]);

function isGroupingParen(tokens, openIndex) {
  const prev = tokens[openIndex - 1];
  if (!prev) return true;
  if (prev.type === 'punct') {
    if (prev.value === ')') return Boolean(prev.closesControl);
    return ![']', '}', '++', '--'].includes(prev.value);
  }
  if (prev.type === 'ident') return GROUPING_AFTER_KEYWORDS.has(prev.value);
  return false;
}

function groupedCalleeEnd(tokens, matches, index) {
  let end = index;
  while (tokens[end + 1]?.type === 'punct' && tokens[end + 1].value === ')') {
    const open = matches.get(end + 1);
    if (open === undefined || open >= index || !isGroupingParen(tokens, open)) break;
    end += 1;
  }
  return end;
}

function isNodeTestModuleSpecifier(token) {
  return token?.type === 'string' && (token.value === 'node:test' || token.value === 'test');
}

function collectTestHelperNames(tokens, matches) {
  const namespaces = new Set();
  for (let i = 0; i + 4 < tokens.length; i += 1) {
    if (!(tokens[i]?.type === 'punct' && tokens[i].value === '*')) continue;
    if (!(tokens[i + 1]?.type === 'ident' && tokens[i + 1].value === 'as' && !isPropertyAccessAt(tokens, i + 1))) continue;
    if (!(tokens[i + 2]?.type === 'ident')) continue;
    if (!(tokens[i + 3]?.type === 'ident' && tokens[i + 3].value === 'from' && !isPropertyAccessAt(tokens, i + 3))) continue;
    if (!isNodeTestModuleSpecifier(tokens[i + 4])) continue;
    let hasImport = false;
    for (let k = i - 1; k >= 0; k -= 1) {
      const token = tokens[k];
      if (token.type === 'punct' && (token.value === ';' || token.value === '{' || token.value === '}')) break;
      if (token.type === 'ident' && token.value === 'import' && !isPropertyAccessAt(tokens, k)) {
        hasImport = true;
        break;
      }
      if (token.type === 'ident' && ['export', 'const', 'let', 'var'].includes(token.value)) break;
    }
    if (hasImport) namespaces.add(tokens[i + 2].value);
  }
  const contextNames = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (!(tokens[i]?.type === 'punct' && tokens[i].value === '(')) continue;
    const close = matches.get(i);
    if (close === undefined) continue;
    let isFunctionParams = false;
    if (tokens[close + 1]?.type === 'punct' && tokens[close + 1].value === '=>') {
      isFunctionParams = true;
    } else if (tokens[i - 1]?.type === 'ident' && !isPropertyAccessAt(tokens, i - 1)) {
      if (tokens[i - 1].value === 'function') isFunctionParams = true;
      else if (tokens[i - 2]?.type === 'ident' && tokens[i - 2].value === 'function'
          && !isPropertyAccessAt(tokens, i - 2)) {
        isFunctionParams = true;
      } else if (tokens[i - 2]?.type === 'punct' && tokens[i - 2].value === '*'
          && tokens[i - 3]?.type === 'ident' && tokens[i - 3].value === 'function'
          && !isPropertyAccessAt(tokens, i - 3)) {
        isFunctionParams = true;
      }
    }
    if (!isFunctionParams) continue;
    let j = i + 1;
    while (j < close) {
      let k = j;
      if (tokens[k]?.type === 'punct' && tokens[k].value === '...') k += 1;
      if (tokens[k]?.type === 'ident' && tokens[k].value === 't') contextNames.add('t');
      while (k < close) {
        const token = tokens[k];
        if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
          const nestedClose = matches.get(k);
          if (nestedClose !== undefined && nestedClose < close) {
            k = nestedClose + 1;
            continue;
          }
        }
        if (token.type === 'punct' && token.value === ',') {
          k += 1;
          break;
        }
        k += 1;
      }
      j = k;
    }
  }
  return { namespaces, contextNames };
}

function focusedCallReceiverHasOptions(tokens, index, helpers) {
  let receiverIndex = index - 2;
  if (tokens[receiverIndex]?.type === 'punct' && tokens[receiverIndex].value === '?') {
    receiverIndex -= 1;
  }
  const receiver = tokens[receiverIndex];
  if (!(receiver?.type === 'ident') || isPropertyAccessAt(tokens, receiverIndex)) return false;
  return helpers.namespaces.has(receiver.value) || helpers.contextNames.has(receiver.value);
}

function isTernaryQuestionAt(tokens, index) {
  const token = tokens[index];
  if (!(token?.type === 'punct' && token.value === '?')) return false;
  if (token.adjacentNext === '.' || token.adjacentNext === '?') return false;
  const prev = tokens[index - 1];
  if (prev?.type === 'punct' && prev.value === '?' && prev.adjacentNext === '?') return false;
  return true;
}

function topLevelBinaryInfo(tokens, matches, start, end) {
  let lastAnd = -1;
  let hasOrLike = false;
  let hasOther = false;
  let i = start;
  while (i < end) {
    const token = tokens[i];
    if (token.type === 'punct') {
      if (token.value === '(' || token.value === '[' || token.value === '{') {
        const close = matches.get(i);
        if (close !== undefined && close < end) {
          i = close + 1;
          continue;
        }
      }
      if (token.value === '&' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '&') {
        lastAnd = i;
        i += 2;
        continue;
      }
      if (token.value === '|' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '|') {
        hasOrLike = true;
        i += 2;
        continue;
      }
      if (token.value === '?' && token.adjacentNext === '?'
          && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '?') {
        hasOrLike = true;
        i += 2;
        continue;
      }
      if (token.value === '?' && token.adjacentNext === '.' && tokens[i + 1]?.type === 'punct'
          && tokens[i + 1].value === '.') {
        i += 2;
        continue;
      }
      if (token.value === '.') {
        i += 1;
        continue;
      }
      if (['+', '-', '*', '/', '%', '<', '>', '=', '!', '^', '~', '|', '&', '=>'].includes(token.value)) {
        hasOther = true;
      }
    }
    i += 1;
  }
  return { lastAnd, hasOrLike, hasOther };
}

function rangeMayYieldMember(tokens, matches, start, end, memberIndex) {
  if (!(memberIndex >= start && memberIndex < end)) return false;
  let segStart = start;
  let i = start;
  while (i < end) {
    const token = tokens[i];
    if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(i);
      if (close !== undefined && close < end) {
        i = close + 1;
        continue;
      }
    }
    if (token.type === 'punct' && token.value === ',') {
      if (memberIndex < i) return false;
      segStart = i + 1;
    }
    i += 1;
  }
  if (memberIndex < segStart) return false;

  let question = -1;
  i = segStart;
  while (i < end) {
    const token = tokens[i];
    if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(i);
      if (close !== undefined && close < end) {
        i = close + 1;
        continue;
      }
    }
    if (isTernaryQuestionAt(tokens, i)) {
      question = i;
      break;
    }
    i += 1;
  }
  if (question !== -1) {
    if (memberIndex < question) return false;
    let depth = 1;
    let colon = -1;
    i = question + 1;
    while (i < end) {
      const token = tokens[i];
      if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
        const close = matches.get(i);
        if (close !== undefined && close < end) {
          i = close + 1;
          continue;
        }
      }
      if (isTernaryQuestionAt(tokens, i)) {
        depth += 1;
      } else if (token.type === 'punct' && token.value === ':') {
        depth -= 1;
        if (depth === 0) {
          colon = i;
          break;
        }
      }
      i += 1;
    }
    if (colon === -1) return false;
    if (memberIndex < colon) {
      return rangeMayYieldMember(tokens, matches, question + 1, colon, memberIndex);
    }
    return rangeMayYieldMember(tokens, matches, colon + 1, end, memberIndex);
  }

  const info = topLevelBinaryInfo(tokens, matches, segStart, end);
  if (info.hasOrLike) return true;
  if (info.lastAnd !== -1) {
    if (memberIndex <= info.lastAnd) return false;
    return rangeMayYieldMember(tokens, matches, info.lastAnd + 1, end, memberIndex);
  }
  if (info.hasOther) return false;
  return true;
}

function memberCallPropertyEnd(tokens, matches, index) {
  let at = index;
  if (tokens[at]?.type === 'punct' && tokens[at].value === '?') {
    if (!(tokens[at + 1]?.type === 'punct' && tokens[at + 1].value === '.')) return -1;
    at += 2;
  } else if (tokens[at]?.type === 'punct' && tokens[at].value === '.') {
    at += 1;
  } else {
    return -1;
  }
  const prop = tokens[at];
  if (prop?.type === 'ident' && (prop.value === 'call' || prop.value === 'apply')) return at;
  if (prop?.type === 'punct' && prop.value === '[') {
    const close = matches.get(at);
    if (close === undefined) return -1;
    const lit = staticLiteralTokenWithGrouping(tokens, matches, at + 1, close);
    const name = lit ? staticStringValue(lit) : null;
    if (name === 'call' || name === 'apply') return close;
  }
  return -1;
}

function isCalleeInvokedAt(tokens, matches, index) {
  if (isCallStartAt(tokens, index)) return true;
  const propEnd = memberCallPropertyEnd(tokens, matches, index);
  if (propEnd < 0) return false;
  const callAt = groupedCalleeEnd(tokens, matches, propEnd) + 1;
  return isCallStartAt(tokens, callAt);
}

function isGroupedExpressionInvocation(tokens, matches, baseIndex, memberEnd) {
  let open = -1;
  let close = -1;
  for (let k = baseIndex - 1; k >= 0; k -= 1) {
    if (tokens[k]?.type === 'punct' && tokens[k].value === '(') {
      const candidateClose = matches.get(k);
      if (candidateClose !== undefined && candidateClose > memberEnd) {
        open = k;
        close = candidateClose;
        break;
      }
    }
  }
  if (open < 0 || !isGroupingParen(tokens, open)) return false;
  if (!rangeMayYieldMember(tokens, matches, open + 1, close, memberEnd)) return false;
  let end = close;
  while (tokens[end + 1]?.type === 'punct' && tokens[end + 1].value === ')') {
    const outerOpen = matches.get(end + 1);
    if (outerOpen === undefined || outerOpen >= open || !isGroupingParen(tokens, outerOpen)) break;
    end += 1;
  }
  return isCalleeInvokedAt(tokens, matches, end + 1);
}

function collectFocusedTestFindings(tokens, matches, rel, findings) {
  const flag = (token) => {
    findings.push({
      code: 'LINT_FOCUSED_TEST',
      path: rel,
      line: token?.line ?? 0,
      message: 'focused test (.only / only: true) found',
    });
  };
  const helpers = collectTestHelperNames(tokens, matches);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'ident' || !TEST_CALLEES.has(token.value)) continue;
    const prev = tokens[i - 1];
    if (prev?.type === 'punct' && prev.value === '#') continue;
    const propertyAccess = isPropertyAccessAt(tokens, i);
    const optionsAllowed = !propertyAccess || focusedCallReceiverHasOptions(tokens, i, helpers);
    if (prev?.type === 'ident' && (prev.value === 'function' || prev.value === 'class')) continue;
    const immediate = groupedCalleeEnd(tokens, matches, i) + 1;
    const nextToken = tokens[immediate];
    if (nextToken?.type === 'punct' && nextToken.value === '[') {
      const close = matches.get(immediate);
      if (close !== undefined) {
        const lit = staticLiteralTokenWithGrouping(tokens, matches, immediate + 1, close);
        const callAt = groupedCalleeEnd(tokens, matches, close) + 1;
        const invoked = isCalleeInvokedAt(tokens, matches, callAt)
          || isGroupedExpressionInvocation(tokens, matches, i, close);
        if (lit && staticStringValue(lit) === 'only' && invoked) flag(lit);
      }
      continue;
    }
    let memberIndex = null;
    let openIndex = null;
    if (nextToken?.type === 'punct' && nextToken.value === '(') {
      openIndex = immediate;
    } else if (
      nextToken?.type === 'punct'
      && nextToken.value === '?'
      && tokens[immediate + 1]?.type === 'punct'
      && tokens[immediate + 1].value === '.'
    ) {
      const afterOptional = immediate + 2;
      if (tokens[afterOptional]?.type === 'punct' && tokens[afterOptional].value === '(') {
        openIndex = afterOptional;
      } else {
        memberIndex = afterOptional;
      }
    } else if (nextToken?.type === 'punct' && nextToken.value === '.') {
      memberIndex = immediate + 1;
    }
    if (openIndex !== null) {
      if (optionsAllowed) scanTestCallArguments(tokens, matches, openIndex, flag);
      continue;
    }
    if (memberIndex === null) continue;
    const prop = tokens[memberIndex];
    let propToken = null;
    let memberEnd = -1;
    if (prop?.type === 'punct' && prop.value === '[') {
      const close = matches.get(memberIndex);
      if (close === undefined) continue;
      const lit = staticLiteralTokenWithGrouping(tokens, matches, memberIndex + 1, close);
      if (lit && staticStringValue(lit) === 'only') {
        propToken = lit;
        memberEnd = close;
      }
    } else if (prop?.type === 'ident' && prop.value === 'only') {
      propToken = prop;
      memberEnd = memberIndex;
    }
    if (propToken) {
      const callAt = groupedCalleeEnd(tokens, matches, memberEnd) + 1;
      const invoked = isCalleeInvokedAt(tokens, matches, callAt)
        || isGroupedExpressionInvocation(tokens, matches, i, memberEnd);
      if (invoked) flag(propToken);
    }
  }
}

function lintCodeTokens(rel, isTest, text, findings, moduleMode) {
  const isModule = moduleMode === undefined ? path.extname(rel) !== '.cjs' : moduleMode;
  const tokens = tokenize(text, isModule);
  const matches = matchBrackets(tokens);
  const braceStack = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'punct' && token.value === '{') {
      let kind = token.braceKind ?? 'object';
      if (kind === 'object' && isModuleClauseBrace(tokens, index)) kind = 'module';
      braceStack.push(kind);
    } else if (token.type === 'punct' && token.value === '}') {
      braceStack.pop();
    }
    if (token.type === 'ident' && token.value === DEBUG_TOKEN && isDebuggerStatement(tokens, index, braceStack)) {
      findings.push({ code: 'LINT_DEBUGGER', path: rel, line: token.line, message: 'stray debug statement found' });
    }
  }
  if (isTest) collectFocusedTestFindings(tokens, matches, rel, findings);
}

function lintFile(root, rel, findings, packageModule) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const isCode = CODE_EXTENSIONS.has(path.extname(rel));
  const isTest = rel.startsWith('test/');
  if (text.includes('\r')) {
    findings.push({ code: 'LINT_CRLF', path: rel, line: 0, message: 'CRLF line ending found' });
  }
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    if (/^[ \t]*\t/.test(line)) {
      findings.push({ code: 'LINT_TAB_INDENT', path: rel, line: lineNo, message: 'tab indentation is not allowed' });
    }
    if (/[ \t]+$/.test(line)) {
      findings.push({ code: 'LINT_TRAILING_WHITESPACE', path: rel, line: lineNo, message: 'trailing whitespace found' });
    }
    if (CONFLICT_RE.test(line)) {
      findings.push({ code: 'LINT_CONFLICT_MARKER', path: rel, line: lineNo, message: 'merge conflict marker found' });
    }
  }
  if (isCode) {
    const ext = path.extname(rel);
    const isModule = ext === '.mjs' ? true : ext === '.cjs' ? false : packageModule;
    lintCodeTokens(rel, isTest, text, findings, isModule);
  }
  if (path.extname(rel) === '.json') {
    try {
      JSON.parse(text);
    } catch (error) {
      findings.push({ code: 'LINT_JSON_INVALID', path: rel, line: 0, message: error?.message ?? 'invalid JSON' });
    }
  }
}

function packageTypeIsModule(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return pkg?.type === 'module';
  } catch {
    return false;
  }
}

export function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const files = listFiles(resolvedRoot);
  const packageModule = packageTypeIsModule(resolvedRoot);
  const findings = [];
  if (files.length === 0) {
    findings.push({
      code: 'LINT_NO_FILES',
      path: '.',
      line: 0,
      message: 'no files found to lint (missing or empty root)',
    });
  }
  for (const rel of files) lintFile(resolvedRoot, rel, findings, packageModule);
  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: { files: files.length, rules: RULES.length, findings: findings.length },
  };
}

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--root') {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new UsageError('--root requires a directory argument');
      options.root = next;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new UsageError('--root requires a directory argument');
      options.root = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

const USAGE = `Usage: node scripts/lint-gate.mjs [--root <dir>] [--json] [--help]

Options:
  --root <dir>   Repository root (default: repository root next to scripts/)
  --json         Print machine-readable JSON
  --help         Show this help

Exit codes: 0 = OK, 1 = findings, 2 = usage error
`;

function isEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(SCRIPT_PATH);
  } catch {
    return path.resolve(entry) === SCRIPT_PATH;
  }
}

if (isEntrypoint()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(USAGE);
      process.exitCode = 0;
    } else {
      const result = runGuard({ root: options.root });
      if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (result.ok) {
        process.stdout.write(`lint-gate: OK (${result.summary.files} files scanned, ${result.summary.rules} rules)\n`);
      } else {
        for (const finding of result.findings) {
          process.stderr.write(
            `${finding.code} ${finding.path}${finding.line ? `:${finding.line}` : ''}: ${finding.message}\n`,
          );
        }
        process.stderr.write(`lint-gate: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`lint-gate: ${error?.message ?? String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
