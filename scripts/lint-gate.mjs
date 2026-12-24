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
const TEST_CALLEES = new Set(['test', 'describe', 'it', 'suite', 'default', 'only']);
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
const IDENT_START_RE = /[A-Za-z_$\p{ID_Start}]/u;
const IDENT_PART_RE = /[A-Za-z0-9_$\u200C\u200D\p{ID_Continue}]/u;
const NUMBER_RE = /[0-9]/;

function walk(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.isFile() || (entry.isSymbolicLink() && isSymlinkFile(full))) {
      out.push(full);
    }
  }
}

function isSymlinkFile(full) {
  try {
    return fs.statSync(full).isFile();
  } catch {
    return false;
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

function isLineTerminatorChar(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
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
  if (ch === '\u2028' || ch === '\u2029') return { decoded: '', next: i + 1, newlines: 1 };
  const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' };
  if (Object.prototype.hasOwnProperty.call(simple, ch)) {
    return { decoded: simple[ch], next: i + 1, newlines: 0 };
  }
  if (ch === '0' && !/[0-7]/.test(text[i + 1] ?? '')) {
    return { decoded: '\0', next: i + 1, newlines: 0 };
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
  if (/[0-7]/.test(ch)) {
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

function currentFunctionContext(braceKinds) {
  for (let i = braceKinds.length - 1; i >= 0; i -= 1) {
    const frame = braceKinds[i];
    if (frame.functionBody) {
      return { async: Boolean(frame.functionAsync), generator: Boolean(frame.functionGenerator) };
    }
  }
  return { async: false, generator: false };
}

function isAwaitKeywordContext(braceKinds, isModule) {
  return Boolean(isModule || currentFunctionContext(braceKinds).async);
}

function isYieldKeywordContext(braceKinds, isModule) {
  return Boolean(isModule || currentFunctionContext(braceKinds).generator);
}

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
    if (prev.value === ')' && prev.closesControl) return true;
    if (prev.value === ':' && isStatementColon(tokens, i, braceKinds)) return true;
  }
  if (prev.type === 'ident' && !isPropertyAccessAt(tokens, i) && prev.value === 'else') return true;
  const endish =
    ['ident', 'number', 'string', 'template', 'regex'].includes(prev.type)
    || (prev.type === 'punct' && (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--'));
  if (!endish || !(current.line > prev.line)) return false;
  if (prev.type === 'ident' && !isPropertyAccessAt(tokens, i)) {
    if (prev.value === 'of') {
      if (prev.forOf) return false;
    } else if (prev.value === 'await') {
      if (prev.isKeyword) return false;
    } else if (STATEMENT_CONTINUATION_KEYWORDS.has(prev.value)) {
      return false;
    }
  }
  return true;
}

function isClassMemberNameStart(tokens, braceKinds) {
  const top = braceKinds[braceKinds.length - 1];
  if (!top || !(top.kind === 'class-decl' || top.kind === 'class-expr')) return false;
  const token = tokens[tokens.length - 1];
  const prevIndex = tokens.length - 2;
  const prev = tokens[prevIndex];
  if (!prev) return true;
  if (prev.type === 'punct') {
    if (prev.value === '{' || prev.value === '}' || prev.value === ';') return true;
    if (prev.value === '*') {
      const beforeStar = tokens[prevIndex - 1];
      if (!beforeStar) return true;
      if (beforeStar.type === 'ident' && !isPropertyAccessAt(tokens, prevIndex - 1)
          && ['static', 'async', 'get', 'set'].includes(beforeStar.value)) return true;
      if (beforeStar.type === 'punct' && ['{', '}', ';'].includes(beforeStar.value)) return true;
      return typeof beforeStar.line === 'number' && beforeStar.line < token.line;
    }
    return false;
  }
  if (prev.type === 'ident') {
    if (isPropertyAccessAt(tokens, prevIndex)) return false;
    if (['static', 'get', 'set', 'async', 'accessor'].includes(prev.value)) return true;
    return typeof prev.line === 'number' && prev.line < token.line;
  }
  return typeof prev.line === 'number' && prev.line < token.line;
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
      if (parenDepth === 0) {
        if (token.value === '}') {
          let depth = 1;
          let open = -1;
          for (let j = i - 1; j >= 0; j -= 1) {
            const inner = tokens[j];
            if (inner.type !== 'punct') continue;
            if (inner.value === '}') depth += 1;
            else if (inner.value === '{') {
              depth -= 1;
              if (depth === 0) {
                open = j;
                break;
              }
            }
          }
          if (open < 0) return null;
          const beforeOpen = tokens[open - 1];
          let skippable = false;
          if (beforeOpen?.type === 'ident' && !isPropertyAccessAt(tokens, open - 1)
              && (beforeOpen.value === 'extends' || beforeOpen.value === 'class')) {
            skippable = true;
          }
          if (beforeOpen?.type === 'punct' && beforeOpen.value === ')' && !beforeOpen.closesControl
              && findFunctionKeywordForParen(tokens, beforeOpen.openIndex)) {
            skippable = true;
          }
          if (!skippable) return null;
          i = open;
          continue;
        }
        if ([';', '{', '=', ',', ':'].includes(token.value)) return null;
      }
      continue;
    }
    if (
      parenDepth === 0
      && token.type === 'ident'
      && token.value === 'class'
      && !isPropertyAccessAt(tokens, i)
      && !token.classMemberName
    ) {
      const prev = tokens[i - 1];
      if (prev?.type === 'ident' && prev.value === 'extends' && !isPropertyAccessAt(tokens, i - 1)) {
        continue;
      }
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
  const fnIndex = tokens.lastIndexOf(fn);
  return {
    kind: fn.declaration ? 'block' : 'fn-expr',
    ownerIndex: fn.declaration ? null : fnIndex,
    ...functionKeywordFlags(tokens, fnIndex),
  };
}

function classHeritageFrame(tokens, closeIndex) {
  const close = tokens[closeIndex];
  if (!close || close.type !== 'punct' || close.value !== '}') return null;
  let extendsIndex = -1;
  if (close.braceKind === 'class-expr' || close.braceKind === 'fn-expr') {
    if (!Number.isInteger(close.braceOwnerIndex)) return null;
    let ownerIndex = close.braceOwnerIndex;
    while (ownerIndex > 0) {
      const beforeOwner = tokens[ownerIndex - 1];
      const prefix = beforeOwner?.type === 'ident' && !isPropertyAccessAt(tokens, ownerIndex - 1)
        && (beforeOwner.value === 'new'
          || (close.braceKind === 'fn-expr' && beforeOwner.value === 'async'));
      if (!prefix) break;
      ownerIndex -= 1;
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
    if ((token.value === 'await' || token.value === 'yield') && !token.isKeyword) return true;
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

function functionKeywordFlags(tokens, fnIndex) {
  const before = tokens[fnIndex - 1];
  const functionToken = tokens[fnIndex];
  const after = tokens[fnIndex + 1];
  return {
    functionBody: true,
    functionAsync: Boolean(
      before?.type === 'ident'
      && before.value === 'async'
      && !isPropertyAccessAt(tokens, fnIndex - 1)
      && before.line === functionToken.line
    ),
    functionGenerator: Boolean(after?.type === 'punct' && after.value === '*'),
  };
}

function methodFlagsForParen(tokens, openIndex) {
  let nameEnd = openIndex - 1;
  let nameStart = nameEnd;
  if (tokens[nameEnd]?.type === 'punct' && tokens[nameEnd].value === ']') {
    let depth = 1;
    let j = nameEnd - 1;
    for (; j >= 0; j -= 1) {
      const token = tokens[j];
      if (token.type !== 'punct') continue;
      if (token.value === ']') depth += 1;
      else if (token.value === '[') {
        depth -= 1;
        if (depth === 0) {
          nameStart = j;
          break;
        }
      }
    }
    if (depth !== 0) return { functionBody: true, functionAsync: false, functionGenerator: false };
  }
  let prefixIndex = nameStart;
  if (tokens[nameStart]?.type === 'ident'
      && tokens[nameStart - 1]?.type === 'punct' && tokens[nameStart - 1].value === '#') {
    prefixIndex = nameStart - 1;
  }
  const generatorIndex = prefixIndex - 1;
  const generator = Boolean(
    tokens[generatorIndex]?.type === 'punct'
    && tokens[generatorIndex].value === '*'
    && !isPropertyAccessAt(tokens, generatorIndex),
  );
  const asyncIndex = generator ? generatorIndex - 1 : prefixIndex - 1;
  const asyncToken = tokens[asyncIndex];
  const nameToken = tokens[nameStart];
  const async = Boolean(
    asyncToken?.type === 'ident'
    && asyncToken.value === 'async'
    && !isPropertyAccessAt(tokens, asyncIndex)
    && typeof asyncToken.line === 'number'
    && typeof nameToken?.line === 'number'
    && asyncToken.line === nameToken.line,
  );
  return { functionBody: true, functionAsync: async, functionGenerator: generator };
}

function arrowFlags(tokens, arrowIndex) {
  const paramsEnd = tokens[arrowIndex - 1];
  let async = false;
  if (paramsEnd?.type === 'punct' && paramsEnd.value === ')' && Number.isInteger(paramsEnd.openIndex)) {
    const openToken = tokens[paramsEnd.openIndex];
    const beforeOpen = tokens[paramsEnd.openIndex - 1];
    if (beforeOpen?.type === 'ident' && beforeOpen.value === 'async'
        && !isPropertyAccessAt(tokens, paramsEnd.openIndex - 1)
        && beforeOpen.line === openToken?.line) {
      async = true;
    }
  } else if (paramsEnd?.type === 'ident') {
    const beforeParam = tokens[arrowIndex - 2];
    if (beforeParam?.type === 'ident' && beforeParam.value === 'async'
        && !isPropertyAccessAt(tokens, arrowIndex - 2)
        && beforeParam.line === paramsEnd.line) {
      async = true;
    }
  }
  return { functionBody: true, functionAsync: async, functionGenerator: false };
}

const ARROW_CONTINUATION_LEFT = new Set([
  '.', '?', ':', ',', '=', '+', '-', '*', '/', '%', '<', '>', '&', '|', '^',
  '=>', '!', '~', '${',
]);
const ARROW_CONTINUATION_START = new Set([
  '.', '?', ':', '(', '[', '=', '+', '-', '*', '/', '%', '<', '>', '&', '|', '^', '${',
]);
const ARROW_CONTINUATION_KEYWORDS = new Set(['in', 'instanceof', 'new', 'typeof', 'void', 'delete']);

function arrowLineContinues(tokens, prevIndex, next) {
  const prev = tokens[prevIndex];
  if (!prev || !next) return false;
  if (prev.type === 'punct') {
    if (prev.value === '(' || prev.value === '[' || prev.value === '{') return true;
    if (ARROW_CONTINUATION_LEFT.has(prev.value)) return true;
  }
  if (prev.type === 'ident' && !isPropertyAccessAt(tokens, prevIndex)) {
    if (prev.value === 'await' || prev.value === 'yield') return Boolean(prev.isKeyword);
    if (ARROW_CONTINUATION_KEYWORDS.has(prev.value)) return true;
  }
  if (next.type === 'template') return true;
  if (next.type === 'punct' && ARROW_CONTINUATION_START.has(next.value)) return true;
  return Boolean(next.type === 'ident' && (next.value === 'in' || next.value === 'instanceof'));
}

function activeConciseArrowContext(tokens, currentToken) {
  if (tokens.length && currentToken
      && typeof tokens[tokens.length - 1].line === 'number'
      && typeof currentToken.line === 'number'
      && currentToken.line > tokens[tokens.length - 1].line
      && !arrowLineContinues(tokens, tokens.length - 1, currentToken)) {
    return null;
  }
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    if (parens === 0 && brackets === 0 && braces === 0
        && i + 1 < tokens.length
        && typeof tokens[i + 1].line === 'number' && typeof tokens[i].line === 'number'
        && tokens[i + 1].line > tokens[i].line
        && !arrowLineContinues(tokens, i, tokens[i + 1])) {
      return null;
    }
    const token = tokens[i];
    if (token.type === 'punct') {
      if (token.value === ')') {
        parens += 1;
        continue;
      }
      if (token.value === ']') {
        brackets += 1;
        continue;
      }
      if (token.value === '}') {
        if (braces === 0 && parens === 0 && brackets === 0) return null;
        braces += 1;
        continue;
      }
      if (token.value === '(') {
        if (parens > 0) parens -= 1;
        continue;
      }
      if (token.value === '[') {
        if (brackets > 0) brackets -= 1;
        continue;
      }
      if (token.value === '{') {
        if (braces > 0) {
          braces -= 1;
          continue;
        }
        if (token.braceKind === 'block' || token.braceKind === 'fn-expr') return null;
        continue;
      }
      if (parens === 0 && brackets === 0 && braces === 0) {
        if (token.value === '=>') return arrowFlags(tokens, i);
        if (token.value === ';' || token.value === ',') return null;
      }
      continue;
    }
    if (parens === 0 && brackets === 0 && braces === 0 && token.type === 'ident'
        && !isPropertyAccessAt(tokens, i)
        && ['return', 'throw', 'case', 'else', 'do'].includes(token.value)) {
      return null;
    }
  }
  return null;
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
    if (prev.value === '=>') {
      return { kind: 'block', ownerIndex: null, ...arrowFlags(tokens, tokens.length - 1) };
    }
    if (prev.value === ')') {
      if (prev.closesControl) return blockFrame;
      const fn = findFunctionKeywordForParen(tokens, prev.openIndex);
      if (fn) return functionFrame(tokens, fn);
      const klass = findClassKeyword(tokens, tokens.length - 1);
      if (klass) return classFrame(tokens, klass);
      if (atStatementLevel && lineBreak) return blockFrame;
      return {
        kind: 'fn-expr',
        ownerIndex: null,
        ...methodFlagsForParen(tokens, prev.openIndex),
      };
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
      if (prev.value === 'extends') return objectFrame;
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

function isUninitializedVarDeclaratorEnd(tokens, index) {
  const token = tokens[index];
  if (token?.type !== 'ident' || isPropertyAccessAt(tokens, index)) return false;
  let k = index - 1;
  let depth = 0;
  let crossedComma = false;
  while (k >= 0) {
    const t = tokens[k];
    if (depth === 0 && tokens[k + 1] && typeof t.line === 'number'
        && typeof tokens[k + 1].line === 'number' && tokens[k + 1].line > t.line) {
      const allowedBreak = t.type === 'ident' && (t.value === 'var' || t.value === 'let');
      if (!allowedBreak && !arrowLineContinues(tokens, k, tokens[k + 1])) return false;
    }
    if (t.type === 'punct') {
      if (t.value === ')' || t.value === ']' || t.value === '}') {
        depth += 1;
        k -= 1;
        continue;
      }
      if (t.value === '(' || t.value === '[' || t.value === '{') {
        if (depth === 0) return false;
        depth -= 1;
        k -= 1;
        continue;
      }
      if (depth > 0) {
        k -= 1;
        continue;
      }
      if (t.value === ',') {
        crossedComma = true;
        k -= 1;
        continue;
      }
      if (t.value === ';') return false;
      if (!crossedComma) return false;
      k -= 1;
      continue;
    }
    if (t.type === 'ident' && depth === 0 && !crossedComma
        && t.value !== 'var' && t.value !== 'let' && t.value !== 'const') {
      return false;
    }
    if (t.type === 'ident' && depth === 0 && (t.value === 'var' || t.value === 'let')) {
      const next = tokens[k + 1];
      if (next?.type === 'punct' && [',', ';', '=', '.', ')', ']', '}', ':'].includes(next.value)) return false;
      return true;
    }
    k -= 1;
  }
  return false;
}

function isRegexStart(tokens, line) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === 'ident') {
    if (isPropertyAccessAt(tokens, tokens.length - 1)) return false;
    const before = tokens[tokens.length - 2];
    if (before?.type === 'ident' && (before.value === 'break' || before.value === 'continue')
        && !isPropertyAccessAt(tokens, tokens.length - 2)
        && before.line === prev.line
        && typeof line === 'number' && typeof prev.line === 'number' && line > prev.line) {
      return true;
    }
    if (typeof line === 'number' && typeof prev.line === 'number' && line > prev.line
        && isUninitializedVarDeclaratorEnd(tokens, tokens.length - 1)) {
      return true;
    }
    if (prev.value === 'of') return Boolean(prev.forOf);
    if (prev.value === 'await' || prev.value === 'yield') return Boolean(prev.isKeyword);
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
      const source = tokens[i - 1];
      const imp = tokens[i - 2];
      if (source?.type === 'ident' && source.value === 'source'
          && !isPropertyAccessAt(tokens, i - 1)
          && imp?.type === 'ident' && imp.value === 'import'
          && !isPropertyAccessAt(tokens, i - 2)) {
        return true;
      }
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
  let fnContext = currentFunctionContext(braceKinds);
  if (value === 'await' || value === 'yield') {
    const arrowContext = activeConciseArrowContext(tokens, { type: 'ident', value, line });
    if (arrowContext) {
      fnContext = {
        async: Boolean(arrowContext.functionAsync),
        generator: Boolean(arrowContext.functionGenerator),
      };
    }
  }
  if (value === 'await') token.isKeyword = Boolean(isModule || fnContext.async);
  else if (value === 'yield') token.isKeyword = Boolean(isModule || fnContext.generator);
  tokens.push(token);
  if (value === 'function' || value === 'class') {
    token.declaration = isStatementBoundaryBefore(tokens, tokens.length - 1, braceKinds, isModule);
  }
  if (value === 'class' && isClassMemberNameStart(tokens, braceKinds)) {
    token.classMemberName = true;
  }
  if (value === 'of') {
    const topParen = parenKinds[parenKinds.length - 1];
    const before = tokens[tokens.length - 2];
    const beforeIndex = tokens.length - 2;
    const isBinding = before?.type === 'ident' && ['const', 'let', 'var'].includes(before.value);
    const beforeIsKeyword = before?.type === 'ident'
      && !isPropertyAccessAt(tokens, beforeIndex)
      && ((before.value === 'await' || before.value === 'yield')
        ? Boolean(before.isKeyword)
        : REGEX_AFTER_KEYWORDS.has(before.value));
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

function pushParen(tokens, parenKinds, line, braceKinds = []) {
  const prevIndex = tokens.length - 1;
  const prev = tokens[prevIndex];
  const container = braceKinds[braceKinds.length - 1]?.kind;
  const inMethodContainer = ['object', 'class-decl', 'class-expr'].includes(container);
  let isControl = false;
  let keyword = null;
  if (prev?.type === 'ident' && !isPropertyAccessAt(tokens, prevIndex) && !inMethodContainer) {
    if (CONTROL_KEYWORDS.has(prev.value)) {
      isControl = true;
      keyword = prev.value;
    } else if (prev.value === 'await' && prev.isKeyword && prevIndex > 0) {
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
    functionBody: Boolean(frame.functionBody),
    functionAsync: Boolean(frame.functionAsync),
    functionGenerator: Boolean(frame.functionGenerator),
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

function atLineStart(text, index) {
  for (let i = index - 1; i >= 0 && !isLineTerminatorChar(text[i]); i -= 1) {
    if (!/\s/.test(text[i])) return false;
  }
  return true;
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
  if (text.charCodeAt(0) === 0xfeff) index = 1;
  if (text[index] === '#' && text[index + 1] === '!') {
    while (index < text.length && !isLineTerminatorChar(text[index])) index += 1;
  }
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
        const interpToken = { type: 'punct', value: '${', line };
        frames.push({ kind: 'interp', braces: 0, interpToken });
        tokens.push(interpToken);
        index += 2;
        continue;
      }
      if (ch === '\r') {
        line += 1;
        frame.value += '\n';
        index += 1;
        if (text[index] === '\n') index += 1;
        continue;
      }
      if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
        line += 1;
        frame.value += ch;
        index += 1;
        continue;
      }
      frame.value += ch;
      index += 1;
      continue;
    }
    const ch = text[index];
    const next = text[index + 1];
    if (/\s/.test(ch)) {
      if (ch === '\r') {
        index += next === '\n' ? 2 : 1;
        line += 1;
        continue;
      }
      if (ch === '\n' || ch === '\u2028' || ch === '\u2029') line += 1;
      index += 1;
      continue;
    }
    if (!isModule && ch === '<' && next === '!' && text[index + 2] === '-' && text[index + 3] === '-') {
      index += 4;
      while (index < text.length && !isLineTerminatorChar(text[index])) index += 1;
      continue;
    }
    if (!isModule && ch === '-' && next === '-' && text[index + 2] === '>' && atLineStart(text, index)) {
      index += 3;
      while (index < text.length && !isLineTerminatorChar(text[index])) index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      index += 2;
      while (index < text.length && !isLineTerminatorChar(text[index])) index += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] === '\r') {
          index += text[index + 1] === '\n' ? 2 : 1;
          line += 1;
          continue;
        }
        if (text[index] === '\n' || text[index] === '\u2028' || text[index] === '\u2029') line += 1;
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
        if (char === '\u2028' || char === '\u2029') {
          line += 1;
          value += char;
          index += 1;
          continue;
        }
        if (char === '\n' || char === '\r') break;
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
    if (ch === '/' && isRegexStart(tokens, line)) {
      const startLine = line;
      index += 1;
      let inClass = false;
      while (index < text.length) {
        const char = text[index];
        if (char === '\\') {
          if (index + 1 < text.length && isLineTerminatorChar(text[index + 1])) {
            const skip = text[index + 1] === '\r' && text[index + 2] === '\n' ? 3 : 2;
            line += 1;
            index += skip;
            continue;
          }
          index += 2;
          continue;
        }
        if (char === '[') inClass = true;
        else if (char === ']') inClass = false;
        else if (char === '/' && !inClass) {
          index += 1;
          break;
        } else if (isLineTerminatorChar(char)) {
          break;
        }
        index += 1;
      }
      while (index < text.length && /[A-Za-z]/.test(text[index])) index += 1;
      tokens.push({ type: 'regex', value: '', line: startLine });
      continue;
    }
    const firstChar = index < text.length ? String.fromCodePoint(text.codePointAt(index)) : '';
    const firstEscape = ch === '\\' ? readIdentifierEscape(text, index) : null;
    if ((firstChar && IDENT_START_RE.test(firstChar)) || firstEscape) {
      let end;
      let value;
      if (firstEscape) {
        end = firstEscape.next;
        value = firstEscape.value;
      } else {
        end = index + firstChar.length;
        value = firstChar;
      }
      while (end < text.length) {
        const partChar = String.fromCodePoint(text.codePointAt(end));
        if (IDENT_PART_RE.test(partChar)) {
          value += partChar;
          end += partChar.length;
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
      pushParen(tokens, parenKinds, line, braceKinds);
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
        frame.interpToken.interpEnd = tokens.length;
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
  if (prev?.type === 'ident' && prev.value === 'as') {
    const star = tokens[index - 2];
    const head = tokens[index - 3];
    if (star?.type === 'punct' && star.value === '*'
        && head?.type === 'ident' && head.value === 'export'
        && !isPropertyAccessAt(tokens, index - 3)) return false;
  }
  if (next?.type === 'punct' && (next.value === ':' || next.value === '=')) return false;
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
        if (t.value === '${' && Number.isInteger(t.interpEnd)) {
          j = Math.max(j + 1, t.interpEnd);
          continue;
        }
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
    if (t?.type === 'punct' && t.value === '${' && Number.isInteger(t.interpEnd)) {
      pos = Math.max(pos + 1, t.interpEnd);
      continue;
    }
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
  'new', 'else', 'do', 'export', 'default', 'extends',
]);

function isGroupingParen(tokens, openIndex) {
  const prev = tokens[openIndex - 1];
  if (!prev) return true;
  if (prev.type === 'punct') {
    if (prev.value === ')') return Boolean(prev.closesControl);
    if (prev.value === '}') return Boolean(prev.closesBlock || prev.moduleClauseEnd);
    if (['.', ']', '++', '--'].includes(prev.value)) return false;
    return true;
  }
  if (prev.type === 'ident') {
    if (isPropertyAccessAt(tokens, openIndex - 1)) return false;
    if (prev.value === 'of') return Boolean(prev.forOf);
    if (prev.value === 'await' || prev.value === 'yield') return Boolean(prev.isKeyword);
    return GROUPING_AFTER_KEYWORDS.has(prev.value);
  }
  return false;
}

function groupedCalleeEnd(tokens, matches, index, startIndex = index) {
  let end = index;
  while (tokens[end + 1]?.type === 'punct' && tokens[end + 1].value === ')') {
    const open = matches.get(end + 1);
    if (open === undefined || open >= startIndex || !isGroupingParen(tokens, open)) break;
    end += 1;
  }
  return end;
}

function isNodeTestModuleInterval(tokens, matches, start, end, allowImport) {
  if (start > end || start < 0) return false;
  const token = tokens[start];
  if (token?.type === 'punct' && token.value === '(' && matches.get(start) === end
      && isGroupingParen(tokens, start)) {
    return isNodeTestModuleInterval(tokens, matches, start + 1, end - 1, allowImport);
  }
  if (token?.type === 'ident' && token.value === 'await' && token.isKeyword
      && !isPropertyAccessAt(tokens, start)) {
    return isNodeTestModuleInterval(tokens, matches, start + 1, end, true);
  }
  if (token?.type === 'ident' && !isPropertyAccessAt(tokens, start)
      && tokens[start + 1]?.type === 'punct' && tokens[start + 1].value === '('
      && matches.get(start + 1) === end) {
    if (token.value === 'require') return isNodeTestRequireCallOpen(tokens, matches, start + 1);
    if (token.value === 'import' && allowImport) return isNodeTestImportCallIndex(tokens, matches, start);
  }
  if (token?.type === 'ident' && token.value === 'module' && !isPropertyAccessAt(tokens, start)
      && tokens[start + 1]?.type === 'punct' && tokens[start + 1].value === '.'
      && tokens[start + 2]?.type === 'ident' && tokens[start + 2].value === 'require'
      && tokens[start + 3]?.type === 'punct' && tokens[start + 3].value === '('
      && matches.get(start + 3) === end) {
    return isNodeTestRequireCallOpen(tokens, matches, start + 3);
  }
  return false;
}

function isNodeTestModuleReceiverEnd(tokens, matches, receiverEnd) {
  const token = tokens[receiverEnd];
  if (!(token?.type === 'punct' && token.value === ')')) return false;
  const open = matches.get(receiverEnd);
  if (open === undefined) return false;
  if (isNodeTestRequireCallOpen(tokens, matches, open)) return true;
  if (isGroupingParen(tokens, open)) {
    return isNodeTestModuleInterval(tokens, matches, open + 1, receiverEnd - 1, false);
  }
  return false;
}

function nodeTestMemberReceiverEnd(tokens, matches, receiverEnd) {
  if (isNodeTestModuleReceiverEnd(tokens, matches, receiverEnd)) return true;
  if (!(tokens[receiverEnd]?.type === 'punct' && tokens[receiverEnd].value === ']')) return false;
  const open = matches.get(receiverEnd);
  if (open === undefined) return false;
  const lit = staticLiteralTokenWithGrouping(tokens, matches, open + 1, receiverEnd);
  const name = lit ? staticStringValue(lit) : null;
  if (name === null || !TEST_CALLEES.has(name)) return false;
  let baseEnd = open - 1;
  if (tokens[baseEnd]?.type === 'punct' && tokens[baseEnd].value === '.'
      && tokens[baseEnd - 1]?.type === 'punct' && tokens[baseEnd - 1].value === '?') {
    baseEnd -= 2;
  }
  if (baseEnd < 0) return false;
  return nodeTestMemberReceiverEnd(tokens, matches, baseEnd);
}

function nodeTestDirectReceiverBeforeProperty(tokens, matches, propertyIndex) {
  let receiverEnd = propertyIndex - 2;
  if (tokens[receiverEnd]?.type === 'punct' && tokens[receiverEnd].value === '?') receiverEnd -= 1;
  return nodeTestMemberReceiverEnd(tokens, matches, receiverEnd);
}

function nodeTestBracketCallInfo(tokens, matches, closeIndex) {
  if (!(tokens[closeIndex]?.type === 'punct' && tokens[closeIndex].value === ']')) return null;
  const open = matches.get(closeIndex);
  if (open === undefined) return null;
  const lit = staticLiteralTokenWithGrouping(tokens, matches, open + 1, closeIndex);
  const name = lit ? staticStringValue(lit) : null;
  if (name === null || (!TEST_CALLEES.has(name) && name !== 'only')) return null;
  let baseEnd = open - 1;
  if (tokens[baseEnd]?.type === 'punct' && tokens[baseEnd].value === '.'
      && tokens[baseEnd - 1]?.type === 'punct' && tokens[baseEnd - 1].value === '?') {
    baseEnd -= 2;
  }
  if (baseEnd < 0 || !nodeTestMemberReceiverEnd(tokens, matches, baseEnd)) return null;
  return { baseEnd, name };
}

function isNodeTestModuleSpecifier(token) {
  return token?.type === 'string' && (token.value === 'node:test' || token.value === 'test');
}

function firstCallArgumentEnd(tokens, matches, open) {
  const close = matches.get(open);
  if (close === undefined) return -1;
  let k = open + 1;
  while (k < close) {
    const t = tokens[k];
    if (t?.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
      const m = matches.get(k);
      if (m !== undefined && m < close) {
        k = m + 1;
        continue;
      }
    }
    if (t?.type === 'punct' && t.value === ',') return k;
    k += 1;
  }
  return close;
}

function staticCallFirstArgumentLiteral(tokens, matches, open) {
  const end = firstCallArgumentEnd(tokens, matches, open);
  if (end < 0) return null;
  return staticLiteralTokenWithGrouping(tokens, matches, open + 1, end);
}

function isRequireBaseAt(tokens, index) {
  const token = tokens[index];
  if (!(token?.type === 'ident' && token.value === 'require')) return false;
  if (!isPropertyAccessAt(tokens, index)) return true;
  return tokens[index - 1]?.type === 'punct' && tokens[index - 1].value === '.'
    && tokens[index - 2]?.type === 'ident' && tokens[index - 2].value === 'module'
    && !isPropertyAccessAt(tokens, index - 2);
}

function isRequireReferenceRange(tokens, matches, start, end) {
  if (start > end) return false;
  if (tokens[start]?.type === 'punct' && tokens[start].value === '('
      && matches.get(start) === end && isGroupingParen(tokens, start)) {
    return isRequireReferenceRange(tokens, matches, start + 1, end - 1);
  }
  if (!(tokens[end]?.type === 'ident' && tokens[end].value === 'require')
      || !isRequireBaseAt(tokens, end)) return false;
  return isPropertyAccessAt(tokens, end) ? start === end - 2 : start === end;
}

function requireBeforeCallOpen(tokens, matches, open) {
  let end = open - 1;
  if (tokens[end]?.type === 'punct' && tokens[end].value === '.'
      && tokens[end - 1]?.type === 'punct' && tokens[end - 1].value === '?'
      && tokens[end - 1].adjacentNext === '.') {
    end -= 2;
  }
  if (isRequireBaseAt(tokens, end)) return true;
  if (tokens[end]?.type === 'punct' && tokens[end].value === ')') {
    const groupOpen = matches.get(end);
    if (groupOpen !== undefined && isGroupingParen(tokens, groupOpen)) {
      return isRequireReferenceRange(tokens, matches, groupOpen + 1, end - 1);
    }
  }
  return false;
}

function isNodeTestRequireCallOpen(tokens, matches, open) {
  if (!(tokens[open]?.type === 'punct' && tokens[open].value === '(')) return false;
  if (!requireBeforeCallOpen(tokens, matches, open)) return false;
  const lit = staticCallFirstArgumentLiteral(tokens, matches, open);
  const specifier = lit ? staticStringValue(lit) : null;
  return specifier === 'node:test' || specifier === 'test';
}

function requireCallInfo(tokens, matches, index) {
  if (!isRequireBaseAt(tokens, index)) return null;
  let start = isPropertyAccessAt(tokens, index) ? index - 2 : index;
  let k = index + 1;
  while (tokens[k]?.type === 'punct' && tokens[k].value === ')'
      && matches.get(k) !== undefined && matches.get(k) < start
      && isGroupingParen(tokens, matches.get(k))) {
    start = matches.get(k);
    k += 1;
  }
  if (tokens[k]?.type === 'punct' && tokens[k].value === '?' && tokens[k].adjacentNext === '.'
      && tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '.') {
    k += 2;
  }
  if (!(tokens[k]?.type === 'punct' && tokens[k].value === '(')) return null;
  const open = k;
  const close = matches.get(open);
  if (close === undefined) return null;
  const lit = staticCallFirstArgumentLiteral(tokens, matches, open);
  const specifier = lit ? staticStringValue(lit) : null;
  if (specifier !== 'node:test' && specifier !== 'test') return null;
  return { start, open, close };
}

function isNodeTestRequireIndex(tokens, matches, index) {
  return Boolean(requireCallInfo(tokens, matches, index));
}

function isNodeTestImportCallIndex(tokens, matches, index) {
  const token = tokens[index];
  if (!(token?.type === 'ident' && token.value === 'import' && !isPropertyAccessAt(tokens, index))) return false;
  if (!(tokens[index + 1]?.type === 'punct' && tokens[index + 1].value === '(')) return false;
  const lit = staticCallFirstArgumentLiteral(tokens, matches, index + 1);
  const name = lit ? staticStringValue(lit) : null;
  return name === 'node:test' || name === 'test';
}

function isNodeTestRequireRhs(tokens, matches, index) {
  let k = index;
  while (tokens[k]?.type === 'punct' && tokens[k].value === '(') k += 1;
  if (tokens[k]?.type === 'ident' && tokens[k].value === 'module' && !isPropertyAccessAt(tokens, k)
      && tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '.'
      && tokens[k + 2]?.type === 'ident' && tokens[k + 2].value === 'require') {
    return isNodeTestRequireIndex(tokens, matches, k + 2);
  }
  return isNodeTestRequireIndex(tokens, matches, k);
}

function isNodeTestAwaitedImportRhs(tokens, matches, index) {
  let k = index;
  while (tokens[k]?.type === 'punct' && tokens[k].value === '(') k += 1;
  if (!(tokens[k]?.type === 'ident' && tokens[k].value === 'await' && tokens[k].isKeyword
      && !isPropertyAccessAt(tokens, k))) return false;
  k += 1;
  while (tokens[k]?.type === 'punct' && tokens[k].value === '(') k += 1;
  return isNodeTestImportCallIndex(tokens, matches, k);
}

function patternEndForAssignedTestImport(tokens, matches, callStart, callClose, requireAwait) {
  if (callClose === undefined) return -1;
  let k = callStart - 1;
  while (k >= 0 && tokens[k]?.type === 'punct' && tokens[k].value === '('
      && matches.get(k) > callClose) {
    k -= 1;
  }
  if (requireAwait) {
    if (!(tokens[k]?.type === 'ident' && tokens[k].value === 'await' && tokens[k].isKeyword
        && !isPropertyAccessAt(tokens, k))) return -1;
    k -= 1;
    while (k >= 0 && tokens[k]?.type === 'punct' && tokens[k].value === '('
        && matches.get(k) > callClose) {
      k -= 1;
    }
  }
  if (k >= 0 && tokens[k]?.type === 'punct' && tokens[k].value === '=') return k - 1;
  return -1;
}

function collectDestructuredTestAliases(tokens, matches, patternEnd, aliases, onAlias, onNamespace) {
  const recordAlias = (name, value) => {
    aliases.set(name, value);
    if (onAlias) onAlias(name, value);
  };
  const recordNamespace = (name) => {
    if (onNamespace) onNamespace(name);
  };
  if (!(tokens[patternEnd]?.type === 'punct' && tokens[patternEnd].value === '}')) return;
  const open = matches.get(patternEnd);
  if (open === undefined) return;
  let k = open + 1;
  while (k < patternEnd) {
    if (tokens[k]?.type === 'punct' && tokens[k].value === ',') {
      k += 1;
      continue;
    }
    if (tokens[k]?.type === 'punct' && tokens[k].value === '...') {
      if (tokens[k + 1]?.type === 'ident' && !isPropertyAccessAt(tokens, k + 1)) {
        recordNamespace(tokens[k + 1].value);
      }
      k += 1;
      while (k < patternEnd && !(tokens[k]?.type === 'punct' && tokens[k].value === ',')) k += 1;
      continue;
    }
    let propEnd = k;
    while (propEnd < patternEnd) {
      const t = tokens[propEnd];
      if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
        const close = matches.get(propEnd);
        if (close !== undefined && close < patternEnd) {
          propEnd = close + 1;
          continue;
        }
      }
      if (t.type === 'punct' && t.value === ',') break;
      propEnd += 1;
    }
    const first = tokens[k];
    let original = null;
    let valueStart = -1;
    if ((first?.type === 'ident' || first?.type === 'string') && k < propEnd) {
      original = first.type === 'string'
        ? (staticStringValue(first) ?? first.value)
        : first.value;
      if (tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === ':') {
        valueStart = k + 2;
      } else if (TEST_CALLEES.has(original)) {
        recordAlias(original, original);
      }
    } else if (first?.type === 'punct' && first.value === '[' && k < propEnd) {
      const keyClose = matches.get(k);
      if (keyClose !== undefined && keyClose < propEnd) {
        const keyToken = staticLiteralTokenWithGrouping(tokens, matches, k + 1, keyClose);
        const keyValue = keyToken ? staticStringValue(keyToken) : null;
        if (keyValue !== null && tokens[keyClose + 1]?.type === 'punct' && tokens[keyClose + 1].value === ':') {
          original = keyValue;
          valueStart = keyClose + 2;
        }
      }
    }
    if (original !== null && valueStart >= 0) {
      const valueToken = tokens[valueStart];
      if (valueToken?.type === 'punct' && valueToken.value === '{') {
        const nestedEnd = matches.get(valueStart);
        if (nestedEnd !== undefined && nestedEnd < propEnd) {
          collectDestructuredTestAliases(tokens, matches, nestedEnd, aliases, recordAlias);
        }
      } else if (valueToken?.type === 'ident' && !isPropertyAccessAt(tokens, valueStart)) {
        if (TEST_CALLEES.has(original)) recordAlias(valueToken.value, original);
      }
    }
    k = propEnd;
  }
}

function propertyChainAt(tokens, matches, start, skipCloses = null) {
  let p = start;
  let saw = false;
  let last = null;
  for (;;) {
    while (skipCloses && skipCloses.has(p)) p += 1;
    const token = tokens[p];
    let propAt = -1;
    if (token?.type === 'punct' && token.value === '[') propAt = p;
    else if (token?.type === 'punct' && token.value === '.') propAt = p + 1;
    else if (token?.type === 'punct' && token.value === '?'
        && tokens[p + 1]?.type === 'punct' && tokens[p + 1].value === '.') propAt = p + 2;
    else break;
    const prop = tokens[propAt];
    if (prop?.type === 'ident') {
      last = prop.value;
      saw = true;
      p = propAt + 1;
      continue;
    }
    if (prop?.type === 'punct' && prop.value === '[') {
      const close = matches.get(propAt);
      if (close === undefined) break;
      const lit = staticLiteralTokenWithGrouping(tokens, matches, propAt + 1, close);
      const name = lit ? staticStringValue(lit) : null;
      if (name === null) break;
      last = name;
      saw = true;
      p = close + 1;
      continue;
    }
    break;
  }
  return { saw, last };
}

function propertyChainAfterModuleCall(tokens, matches, callIndex, callClose) {
  let end = callClose;
  for (;;) {
    const next = tokens[end + 1];
    if (!(next?.type === 'punct' && next.value === ')')) break;
    const open = matches.get(end + 1);
    if (open === undefined || open >= callIndex || !isGroupingParen(tokens, open)) break;
    end += 1;
  }
  return propertyChainAt(tokens, matches, end + 1);
}

function isKnownTestAliasRhs(tokens, matches, start, helpers) {
  let at = start;
  for (let guard = 0; guard < 100; guard += 1) {
    if (!(tokens[at]?.type === 'punct' && tokens[at].value === '('
        && isGroupingParen(tokens, at))) break;
    at += 1;
  }
  const token = tokens[at];
  if (!(token?.type === 'ident' && !isPropertyAccessAt(tokens, at))) return false;
  if (Array.isArray(helpers?.aliasScopes) || Array.isArray(helpers?.namespaceScopes)) {
    return scopedNamespace(token.value, at, helpers)
      || scopedAliasValue(token.value, at, helpers) !== null;
  }
  return Boolean(helpers?.namespaces?.has(token.value) || helpers?.aliases?.has(token.value));
}

function unwrapGroupedRhsRange(tokens, matches, raw) {
  let seg = raw;
  for (let guard = 0; guard < 100; guard += 1) {
    if (!seg || seg.end - seg.start < 2) break;
    if (!(tokens[seg.start]?.type === 'punct' && tokens[seg.start].value === '('
        && isGroupingParen(tokens, seg.start))) break;
    const close = matches.get(seg.start);
    if (close === undefined || close >= seg.end) break;
    let trailingOnlyClosers = true;
    for (let k = close + 1; k < seg.end; k += 1) {
      if (!(tokens[k]?.type === 'punct' && tokens[k].value === ')')) {
        trailingOnlyClosers = false;
        break;
      }
    }
    if (close !== seg.end - 1 && !trailingOnlyClosers) break;
    seg = { start: seg.start + 1, end: close };
  }
  return seg;
}

function trimPatternDefaultSegment(tokens, matches, segment) {
  if (!segment) return null;
  let k = segment.start;
  while (k < segment.end) {
    const token = tokens[k];
    if (token?.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(k);
      if (close !== undefined && close < segment.end) {
        k = close + 1;
        continue;
      }
    }
    if (token?.type === 'punct' && token.value === '=' && tokens[k + 1]?.value !== '=') {
      return { start: segment.start, end: k };
    }
    k += 1;
  }
  return segment;
}

function splitCommaSegments(tokens, matches, open, close) {
  const segments = [];
  let k = open + 1;
  while (k < close) {
    if (tokens[k]?.type === 'punct' && tokens[k].value === ',') {
      segments.push(null);
      k += 1;
      continue;
    }
    const segmentEnd = patternSegmentEnd(tokens, matches, k, close);
    segments.push(segmentEnd > k ? { start: k, end: segmentEnd } : null);
    k = Math.max(segmentEnd, k + 1);
    if (tokens[k]?.type === 'punct' && tokens[k].value === ',') k += 1;
  }
  return segments;
}

function computedStaticKey(tokens, matches, openBracket, segmentEnd) {
  const close = matches.get(openBracket);
  if (close === undefined || close >= segmentEnd) return null;
  const lit = staticLiteralTokenWithGrouping(tokens, matches, openBracket + 1, close);
  if (!lit) return null;
  if (lit.type === 'string') return staticStringValue(lit);
  if (lit.type === 'template' && !lit.hasInterpolation) return lit.value;
  if (lit.type === 'number') return lit.value;
  if (lit.type === 'ident' && (lit.value === 'true' || lit.value === 'false' || lit.value === 'null')) return lit.value;
  return null;
}

function parseObjectPatternEntries(tokens, matches, open, close) {
  const entries = [];
  for (const segment of splitCommaSegments(tokens, matches, open, close)) {
    if (!segment) continue;
    let start = segment.start;
    if (tokens[start]?.type === 'punct' && tokens[start].value === '...') {
      entries.push({ rest: true, key: null, valueSegment: { start: start + 1, end: segment.end } });
      continue;
    }
    const first = tokens[start];
    if (first?.type === 'punct' && first.value === '[') {
      const keyClose = matches.get(start);
      if (keyClose !== undefined && keyClose < segment.end
          && tokens[keyClose + 1]?.type === 'punct' && tokens[keyClose + 1].value === ':') {
        const key = computedStaticKey(tokens, matches, start, segment.end);
        if (key !== null) {
          entries.push({ key: String(key), valueSegment: { start: keyClose + 2, end: segment.end } });
        }
      }
      continue;
    }
    if (first && (first.type === 'ident' || first.type === 'string' || first.type === 'number')) {
      const key = first.type === 'string' ? (staticStringValue(first) ?? first.value) : String(first.value);
      if (tokens[start + 1]?.type === 'punct' && tokens[start + 1].value === ':') {
        entries.push({ key, valueSegment: { start: start + 2, end: segment.end } });
      } else {
        entries.push({ key, valueSegment: { start, end: segment.end } });
      }
    }
  }
  return entries;
}

function parseObjectLiteralEntries(tokens, matches, open, close) {
  const entries = new Map();
  for (const segment of splitCommaSegments(tokens, matches, open, close)) {
    if (!segment) continue;
    let start = segment.start;
    if (tokens[start]?.type === 'punct' && tokens[start].value === '...') continue;
    const first = tokens[start];
    let key = null;
    let valueStart = -1;
    if (first?.type === 'punct' && first.value === '[') {
      const keyClose = matches.get(start);
      if (keyClose !== undefined && keyClose < segment.end
          && tokens[keyClose + 1]?.type === 'punct' && tokens[keyClose + 1].value === ':') {
        const computed = computedStaticKey(tokens, matches, start, segment.end);
        if (computed !== null) {
          key = String(computed);
          valueStart = keyClose + 2;
        }
      }
    } else if (first && (first.type === 'ident' || first.type === 'string' || first.type === 'number')) {
      key = first.type === 'string' ? (staticStringValue(first) ?? first.value) : String(first.value);
      if (tokens[start + 1]?.type === 'punct' && tokens[start + 1].value === ':') {
        valueStart = start + 2;
      } else {
        valueStart = start;
      }
    }
    if (key !== null && valueStart >= 0 && valueStart < segment.end) {
      entries.set(key, { start: valueStart, end: segment.end });
    }
  }
  return entries;
}

function hasKnownTestAliasAssignment(tokens, matches, name, start, end, helpers) {
  const isKnownAliasExpression = (rhsStart) => {
    let k = rhsStart;
    for (let guard = 0; guard < 16; guard += 1) {
      if (isKnownTestAliasRhs(tokens, matches, k, helpers)) return true;
      if (tokens[k]?.type === 'ident' && !isPropertyAccessAt(tokens, k)
          && tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '=') {
        k += 2;
        continue;
      }
      return false;
    }
    return false;
  };
  const assignmentRhsAfterTarget = (targetEnd) => {
    const a = tokens[targetEnd + 1];
    const b = tokens[targetEnd + 2];
    const c = tokens[targetEnd + 3];
    if (a?.type === 'punct' && a.value === '=') {
      if (b?.type === 'punct' && b.value === '=') return -1;
      return targetEnd + 2;
    }
    if (a?.type === 'punct' && b?.type === 'punct' && c?.type === 'punct'
        && c.value === '=') {
      if ((a.value === '&' && b.value === '&')
          || (a.value === '|' && b.value === '|')
          || (a.value === '?' && b.value === '?')) return targetEnd + 4;
    }
    return -1;
  };
  const assignmentRhsForIdent = (identIndex) => assignmentRhsAfterTarget(identIndex);
  const wrappedTargetEnd = (identIndex) => {
    let end = identIndex;
    let expectedOpen = identIndex - 1;
    let sawWrapper = false;
    while (tokens[expectedOpen]?.type === 'punct' && tokens[expectedOpen].value === '('
        && tokens[end + 1]?.type === 'punct' && tokens[end + 1].value === ')'
        && matches.get(end + 1) === expectedOpen) {
      sawWrapper = true;
      end += 1;
      expectedOpen -= 1;
    }
    return sawWrapper ? end : -1;
  };
  const arrayElementSegments = (open, close) => splitCommaSegments(tokens, matches, open, close);
  const segmentKnownAliasFor = (lhsSeg, rhsRawSeg, targetName, depth = 0) => {
    if (!lhsSeg || !rhsRawSeg || depth > 12) return false;
    const lhsTrimmed = trimPatternDefaultSegment(tokens, matches, lhsSeg);
    if (!lhsTrimmed || lhsTrimmed.end <= lhsTrimmed.start) return false;
    const rhsSeg = unwrapGroupedRhsRange(tokens, matches, rhsRawSeg);
    if (!rhsSeg || rhsSeg.end <= rhsSeg.start) return false;
    const first = tokens[lhsTrimmed.start];
    if (first?.type === 'punct' && first.value === '[') {
      const lhsClose = matches.get(lhsTrimmed.start);
      if (lhsClose !== undefined && rhsSeg.start < rhsSeg.end
          && tokens[rhsSeg.start]?.type === 'punct' && tokens[rhsSeg.start].value === '[') {
        const rhsClose = matches.get(rhsSeg.start);
        if (rhsClose !== undefined) {
          const lhsSub = arrayElementSegments(lhsTrimmed.start, lhsClose);
          const rhsSub = arrayElementSegments(rhsSeg.start, rhsClose);
          for (let idx = 0; idx < lhsSub.length; idx += 1) {
            if (segmentKnownAliasFor(lhsSub[idx], rhsSub[idx], targetName, depth + 1)) return true;
          }
          return false;
        }
      }
    }
    if (first?.type === 'punct' && first.value === '{') {
      const lhsClose = matches.get(lhsTrimmed.start);
      if (lhsClose === undefined) return false;
      if (tokens[rhsSeg.start]?.type === 'punct' && tokens[rhsSeg.start].value === '{') {
        const rhsClose = matches.get(rhsSeg.start);
        if (rhsClose !== undefined) {
          const rhsEntries = parseObjectLiteralEntries(tokens, matches, rhsSeg.start, rhsClose);
          for (const entry of parseObjectPatternEntries(tokens, matches, lhsTrimmed.start, lhsClose)) {
            if (entry.rest || entry.key === null) continue;
            const value = rhsEntries.get(entry.key);
            if (!value) continue;
            if (segmentKnownAliasFor(entry.valueSegment, value, targetName, depth + 1)) return true;
          }
          return false;
        }
      }
      const lhsNames = [];
      collectPatternNames(tokens, matches, lhsTrimmed.start, lhsTrimmed.end, lhsNames);
      if (!lhsNames.includes(targetName)) return false;
      return isKnownAliasExpression(rhsSeg.start)
        || isNodeTestRequireRhs(tokens, matches, rhsSeg.start)
        || isNodeTestAwaitedImportRhs(tokens, matches, rhsSeg.start);
    }
    const lhsNames = [];
    collectPatternNames(tokens, matches, lhsTrimmed.start, lhsTrimmed.end, lhsNames);
    if (!lhsNames.includes(targetName)) return false;
    return isKnownAliasExpression(rhsSeg.start)
      || isNodeTestRequireRhs(tokens, matches, rhsSeg.start)
      || isNodeTestAwaitedImportRhs(tokens, matches, rhsSeg.start);
  };
  for (let i = start; i < end; i += 1) {
    if (tokens[i]?.type === 'ident' && tokens[i].value === name && !isPropertyAccessAt(tokens, i)) {
      let rhsStart = assignmentRhsForIdent(i);
      if (rhsStart < 0) {
        const wrappedEnd = wrappedTargetEnd(i);
        if (wrappedEnd >= 0) rhsStart = assignmentRhsAfterTarget(wrappedEnd);
      }
      if (rhsStart >= 0 && isKnownAliasExpression(rhsStart)) return true;
    }
    if (!(tokens[i]?.type === 'punct' && tokens[i].value === '=')) continue;
    const prev = tokens[i - 1];
    if (!(prev?.type === 'punct' && (prev.value === '}' || prev.value === ']'))) continue;
    const open = matches.get(i - 1);
    if (open === undefined) continue;
    const names = [];
    collectPatternNames(tokens, matches, open, i - 1, names);
    if (!names.includes(name)) continue;
    if (isNodeTestRequireRhs(tokens, matches, i + 1)
        || isNodeTestAwaitedImportRhs(tokens, matches, i + 1)) {
      if (prev.value === '}') return true;
      continue;
    }
    if (prev.value === '}' && isKnownAliasExpression(i + 1)) return true;
    const rhsStart = i + 1;
    const rhsFirst = tokens[rhsStart];
    let rhsEnd = rhsStart;
    if (rhsFirst?.type === 'punct' && (rhsFirst.value === '[' || rhsFirst.value === '{')) {
      const rhsClose = matches.get(rhsStart);
      if (rhsClose === undefined) continue;
      rhsEnd = rhsClose + 1;
    } else {
      let probe = rhsStart;
      while (probe < tokens.length) {
        const token = tokens[probe];
        if (token?.type === 'punct' && (token.value === ';' || token.value === ',')) break;
        if (token?.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
          const close = matches.get(probe);
          if (close === undefined) break;
          probe = close + 1;
          continue;
        }
        probe += 1;
      }
      rhsEnd = probe;
    }
    if (segmentKnownAliasFor({ start: open, end: i - 1 }, { start: rhsStart, end: rhsEnd }, name)) return true;
  }
  return false;
}

function collectExecutionRegions(tokens, matches, layout) {
  const regions = [];
  const add = (start, end, kind = 'conditional') => {
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return;
    if (start < 0 || start >= tokens.length) return;
    regions.push({ start, end: Math.min(end, tokens.length), kind });
  };
  const arrowParamsStart = (arrowIndex) => {
    const prev = tokens[arrowIndex - 1];
    if (prev?.type === 'ident') return arrowIndex - 1;
    if (prev?.type === 'punct' && prev.value === ')') {
      const open = matches.get(arrowIndex - 1);
      if (open !== undefined) return open;
    }
    return arrowIndex;
  };
  const isClassStaticBlockOpen = (openIndex) => {
    const prev = tokens[openIndex - 1];
    if (!(prev?.type === 'ident' && prev.value === 'static'
        && !isPropertyAccessAt(tokens, openIndex - 1))) return false;
    const parentIndex = layout.enclosingBrace[openIndex];
    const parent = tokens[parentIndex];
    return Boolean(parent?.type === 'punct' && parent.value === '{'
      && (parent.braceKind === 'class-decl' || parent.braceKind === 'class-expr'));
  };
  for (const open of layout.functionBodies) {
    const close = matches.get(open);
    if (close === undefined) continue;
    if (isClassStaticBlockOpen(open)) {
      add(open, close, 'always');
      continue;
    }
    let start = open;
    if (tokens[open - 1]?.type === 'punct' && tokens[open - 1].value === '=>') {
      start = arrowParamsStart(open - 1);
    } else if (tokens[open - 1]?.type === 'punct' && tokens[open - 1].value === ')') {
      const paramsOpen = matches.get(open - 1);
      if (paramsOpen !== undefined) start = paramsOpen;
    }
    add(start, close, 'function');
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.type === 'punct' && token.value === '=>') {
      const bodyStart = i + 1;
      if (tokens[bodyStart]?.type !== 'punct' || tokens[bodyStart].value !== '{') {
        add(arrowParamsStart(i), conciseArrowBodyEnd(tokens, matches, bodyStart), 'function');
      }
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!(token?.type === 'punct')) continue;
    if ((token.value === '&' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '&')
        || (token.value === '|' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '|')
        || (token.value === '?' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '?')) {
      const isAssignment = tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '=';
      if (!isAssignment) {
        const start = i + 2;
        if (start < tokens.length) add(start, conciseArrowBodyEnd(tokens, matches, start));
      }
      continue;
    }
    if (!isTernaryQuestionAt(tokens, i)) continue;
    let j = i + 1;
    let pending = 0;
    let colon = -1;
    while (j < tokens.length) {
      const next = tokens[j];
      if (next.type === 'punct' && (next.value === '(' || next.value === '[' || next.value === '{')) {
        const close = matches.get(j);
        j = close === undefined ? j + 1 : close + 1;
        continue;
      }
      if (next.type === 'punct' && next.value === '?' && isTernaryQuestionAt(tokens, j)) {
        pending += 1;
        j += 1;
        continue;
      }
      if (next.type === 'punct' && next.value === ':') {
        if (pending > 0) pending -= 1;
        else {
          colon = j;
          break;
        }
      } else if (next.type === 'punct' && (next.value === ';' || next.value === ')' || next.value === ']' || next.value === '}')) {
        break;
      }
      j += 1;
    }
    if (colon >= 0) {
      add(i + 1, colon);
      if (colon + 1 < tokens.length) {
        add(colon + 1, conciseArrowBodyEnd(tokens, matches, colon + 1));
      }
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!(token?.type === 'ident') || isPropertyAccessAt(tokens, i)) continue;
    if (token.value === 'if' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
      const close = matches.get(i + 1);
      if (close === undefined) continue;
      const bodyStart = close + 1;
      if (bodyStart < tokens.length) {
        const bodyEnd = statementBodyEnd(tokens, matches, bodyStart);
        add(bodyStart, bodyEnd);
        if (tokens[bodyEnd]?.type === 'ident' && tokens[bodyEnd].value === 'else') {
          const elseStart = bodyEnd + 1;
          if (elseStart < tokens.length) {
            add(elseStart, statementBodyEnd(tokens, matches, elseStart));
          }
        }
      }
      continue;
    }
    if ((token.value === 'while' || token.value === 'with')
        && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
      const close = matches.get(i + 1);
      if (close !== undefined && close + 1 < tokens.length) {
        add(close + 1, statementBodyEnd(tokens, matches, close + 1));
      }
      continue;
    }
    if (token.value === 'for') {
      let open = i + 1;
      if (tokens[open]?.type === 'ident' && tokens[open].value === 'await') open += 1;
      if (tokens[open]?.type === 'punct' && tokens[open].value === '(') {
        const close = matches.get(open);
        if (close !== undefined && close + 1 < tokens.length) {
          add(close + 1, statementBodyEnd(tokens, matches, close + 1));
        }
      }
      continue;
    }
    if (token.value === 'switch' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
      const close = matches.get(i + 1);
      const body = close === undefined ? -1 : close + 1;
      if (body >= 0 && tokens[body]?.type === 'punct' && tokens[body].value === '{') {
        const bodyClose = matches.get(body);
        if (bodyClose !== undefined) add(body, bodyClose);
      }
      continue;
    }
    if (token.value === 'catch') {
      let body = i + 1;
      if (tokens[body]?.type === 'punct' && tokens[body].value === '(') {
        const close = matches.get(body);
        body = close === undefined ? -1 : close + 1;
      }
      if (body >= 0 && tokens[body]?.type === 'punct' && tokens[body].value === '{') {
        const close = matches.get(body);
        if (close !== undefined) add(body, close);
      }
      continue;
    }
    if (token.value === 'try' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
      const close = matches.get(i + 1);
      if (close !== undefined) add(i + 1, close);
      continue;
    }
    if (token.value === 'do' && i + 1 < tokens.length) {
      add(i + 1, statementBodyEnd(tokens, matches, i + 1), 'always');
    }
  }
  return regions;
}

function buildScopeLayout(tokens, matches) {
  const enclosingBrace = new Array(tokens.length).fill(-1);
  const enclosingParen = new Array(tokens.length).fill(-1);
  const braceStack = [];
  const parenStack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'punct' && (token.value === '}' || token.value === ')')) {
      if (token.value === '}') braceStack.pop();
      else parenStack.pop();
    }
    enclosingBrace[i] = braceStack.length ? braceStack[braceStack.length - 1] : -1;
    enclosingParen[i] = parenStack.length ? parenStack[parenStack.length - 1] : -1;
    if (token.type === 'punct' && token.value === '{') braceStack.push(i);
    if (token.type === 'punct' && token.value === '(') parenStack.push(i);
  }
  const functionBodies = new Set();
  const isMethodContext = (openParen) => {
    const prev = tokens[openParen - 1];
    if (prev?.type === 'punct' && prev.value === ']') {
      const bracketOpen = matches.get(openParen - 1);
      if (bracketOpen === undefined) return false;
      const beforeBracket = tokens[bracketOpen - 1];
      if (beforeBracket?.type === 'ident'
          && (beforeBracket.value === 'function' || beforeBracket.value === 'extends')) return false;
      return true;
    }
    if (!prev || !['ident', 'string', 'number'].includes(prev.type)) return false;
    const nameIdx = openParen - 1;
    let beforeNameIdx = nameIdx - 1;
    if (prev.type === 'ident' && tokens[nameIdx - 1]?.type === 'punct' && tokens[nameIdx - 1].value === '#') {
      beforeNameIdx = nameIdx - 2;
    } else if (prev.type === 'ident' && isPropertyAccessAt(tokens, nameIdx)) {
      return false;
    }
    const before = tokens[beforeNameIdx];
    if (prev.type === 'ident' && prev.value === 'function') return false;
    if (prev.type === 'ident' && prev.value === 'await' && before?.type === 'ident' && before.value === 'for') return false;
    if (before?.type === 'ident' && before.value === 'extends') return false;
    if (before?.type === 'ident' && before.value === 'function') return false;
    if (before?.type === 'punct' && before.value === '*' && tokens[beforeNameIdx - 1]?.value === 'function') return false;
    if (before?.type === 'ident' && before.value === 'new') return false;
    return true;
  };
  const isStaticBlockOpen = (openIndex) => {
    const prevIndex = openIndex - 1;
    const prev = tokens[prevIndex];
    if (!(prev?.type === 'ident' && prev.value === 'static' && !isPropertyAccessAt(tokens, prevIndex))) return false;
    const parentIndex = enclosingBrace[openIndex];
    const parent = tokens[parentIndex];
    return Boolean(parent?.type === 'punct' && parent.value === '{'
      && (parent.braceKind === 'class-decl' || parent.braceKind === 'class-expr'));
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.type === 'punct' && tokens[i].value === '{' && isStaticBlockOpen(i)) functionBodies.add(i);
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'punct' && token.value === '(') {
      const pClose = matches.get(i);
      if (pClose === undefined) continue;
      const bodyOpen = pClose + 1;
      const parentBrace = tokens[enclosingBrace[i]];
      const inMethodContainer = parentBrace?.type === 'punct' && parentBrace.value === '{'
        && ['object', 'class-decl', 'class-expr'].includes(parentBrace.braceKind);
      if (inMethodContainer && tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{'
          && isMethodContext(i) && matches.get(bodyOpen) !== undefined) {
        functionBodies.add(bodyOpen);
      }
      continue;
    }
    if (token.type === 'punct' && token.value === '=>') {
      const bodyStart = i + 1;
      if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{'
          && matches.get(bodyStart) !== undefined) {
        functionBodies.add(bodyStart);
      }
      continue;
    }
    if (token.type === 'ident' && token.value === 'function' && !isPropertyAccessAt(tokens, i)) {
      let j = i + 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
      if (tokens[j]?.type === 'ident') j += 1;
      if (!(tokens[j]?.type === 'punct' && tokens[j].value === '(')) continue;
      const pClose = matches.get(j);
      if (pClose === undefined) continue;
      const bodyOpen = pClose + 1;
      if (tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{'
          && matches.get(bodyOpen) !== undefined) {
        functionBodies.add(bodyOpen);
      }
    }
  }
  return { enclosingBrace, enclosingParen, functionBodies };
}

function scopeRangeFor(tokens, matches, layout, index, kind) {
  if (kind === 'module') return { start: 0, end: tokens.length };
  const safeIndex = Math.max(0, Math.min(index, tokens.length - 1));
  if (kind === 'var') {
    let functionOpen = -1;
    for (let b = layout.enclosingBrace[safeIndex]; b >= 0; b = layout.enclosingBrace[b]) {
      if (layout.functionBodies.has(b)) {
        functionOpen = b;
        break;
      }
    }
    return functionOpen >= 0
      ? { start: functionOpen, end: matches.get(functionOpen) ?? tokens.length }
      : { start: 0, end: tokens.length };
  }
  const enclosingParen = layout.enclosingParen[safeIndex];
  if (enclosingParen >= 0 && isForHeaderOpen(tokens, enclosingParen)) {
    const headerClose = matches.get(enclosingParen) ?? enclosingParen;
    const bodyStart = headerClose + 1;
    let scopeEnd;
    if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{') {
      scopeEnd = matches.get(bodyStart) ?? bodyStart;
    } else {
      scopeEnd = statementBodyEnd(tokens, matches, bodyStart);
    }
    return { start: enclosingParen + 1, end: scopeEnd };
  }
  const enclosing = layout.enclosingBrace[safeIndex];
  if (enclosing >= 0) return { start: enclosing, end: matches.get(enclosing) ?? tokens.length };
  return { start: 0, end: tokens.length };
}

function findDeclarationKeywordBefore(tokens, matches, startIndex) {
  for (let k = startIndex - 1; k >= 0; k -= 1) {
    const token = tokens[k];
    if (!token) break;
    const next = tokens[k + 1];
    if (next && next.line > token.line
        && !lineContinuesExpression(tokens, k, next)
        && !(token.type === 'ident' && ['const', 'let', 'var'].includes(token.value))) break;
    if (token.type === 'punct' && (token.value === ')' || token.value === ']' || token.value === '}')) {
      const open = matches.get(k);
      if (open !== undefined && open < k) {
        k = open;
        continue;
      }
      break;
    }
    if (token.type === 'punct' && [';', '{', '}', '=>'].includes(token.value)) break;
    if (token.type === 'ident' && !isPropertyAccessAt(tokens, k)) {
      if (['const', 'let', 'var'].includes(token.value)) return token.value;
      if (['return', 'throw', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
        'function', 'class', 'try', 'catch', 'finally', 'with', 'export', 'default',
        'break', 'continue'].includes(token.value)) break;
    }
  }
  return null;
}

function findVisibleDeclarationScope(declarations, name, index) {
  let best = null;
  for (const binding of declarations) {
    if (binding.name !== name || index < binding.start || index >= binding.end) continue;
    if (!best || (binding.end - binding.start) < (best.end - best.start)) best = binding;
  }
  return best ? { start: best.start, end: best.end } : null;
}

function findScopedBinding(scopes, name, index) {
  if (!Array.isArray(scopes)) return null;
  let best = null;
  for (const scope of scopes) {
    if (scope.name !== name || index < scope.start || index >= scope.end || scope.pos > index) continue;
    if (!best || scope.pos > best.pos
        || (scope.pos === best.pos && (scope.end - scope.start) < (best.end - best.start))
        || (scope.pos === best.pos && scope.start === best.start
          && scope.end === best.end && (scope.seq ?? 0) > (best.seq ?? 0))) {
      best = scope;
    }
  }
  return best;
}

function bindingRecencyCompare(a, b) {
  if (a.pos !== b.pos) return a.pos - b.pos;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

function findLatestBinding(name, index, helpers) {
  const aliases = findScopedBinding(helpers?.aliasScopes, name, index);
  const namespaces = findScopedBinding(helpers?.namespaceScopes, name, index);
  if (!aliases) return namespaces ?? null;
  if (!namespaces) return aliases;
  const diff = bindingRecencyCompare(namespaces, aliases);
  if (diff > 0) return namespaces;
  if (diff < 0) return aliases;
  return aliases.kind === 'namespace' || aliases.namespace ? aliases : namespaces;
}

function scopedAliasValue(name, index, helpers) {
  if (name === null || name === undefined) return null;
  if (Array.isArray(helpers?.aliasScopes) || Array.isArray(helpers?.namespaceScopes)) {
    const found = findLatestBinding(name, index, helpers);
    if (!found || found.kind === 'clear' || found.kind === 'namespace') return null;
    return found.value ?? null;
  }
  return helpers?.aliases?.get(name) ?? null;
}

function scopedNamespace(name, index, helpers) {
  if (Array.isArray(helpers?.aliasScopes) || Array.isArray(helpers?.namespaceScopes)) {
    const found = findLatestBinding(name, index, helpers);
    return Boolean(found && (found.kind === 'namespace' || found.namespace));
  }
  return Boolean(helpers?.namespaces?.has(name));
}

function collectTestImports(tokens, matches) {
  const namespaces = new Set();
  const namespaceScopes = [];
  const aliases = new Map();
  const aliasScopes = [];
  const nonTestBindings = [];
  const layout = buildScopeLayout(tokens, matches);
  const executionRegions = collectExecutionRegions(tokens, matches, layout);
  let declarationBindings = collectShadowBindings(tokens, matches, {
    aliases: new Map(),
    namespaces: new Set(),
  });
  const restrictToRegions = (scope, index, functionOnly) => {
    let region = null;
    for (const candidate of executionRegions) {
      if (candidate.kind === 'always') continue;
      if (functionOnly && candidate.kind !== 'function') continue;
      if (index < candidate.start || index >= candidate.end) continue;
      if (!region || (candidate.end - candidate.start) < (region.end - region.start)) {
        region = candidate;
      }
    }
    if (!region) return scope;
    const start = Math.max(scope.start, region.start);
    const end = Math.min(scope.end, region.end);
    if (start < end && index >= start && index < end) return { start, end };
    return scope;
  };
  const restrictWriteScope = (scope, index) => restrictToRegions(scope, index, false);
  const restrictAliasScope = (scope, index) => restrictToRegions(scope, index, true);
  let bindingSeq = 0;
  const pushAlias = (name, value, scope, pos) => {
    if (typeof name !== 'string' || !name) return;
    aliases.set(name, value);
    bindingSeq += 1;
    aliasScopes.push({
      name, value, kind: 'alias', start: scope.start, end: scope.end, pos, seq: bindingSeq,
    });
  };
  const pushNamespace = (name, scope, pos) => {
    if (typeof name !== 'string' || !name) return;
    namespaces.add(name);
    bindingSeq += 1;
    namespaceScopes.push({
      name, kind: 'namespace', namespace: true, start: scope.start, end: scope.end, pos, seq: bindingSeq,
    });
  };
  const pushClear = (name, scope, pos) => {
    if (typeof name !== 'string' || !name) return;
    bindingSeq += 1;
    aliasScopes.push({
      name, value: null, kind: 'clear', start: scope.start, end: scope.end, pos, seq: bindingSeq,
    });
  };
  const scopeForWrite = (name, index) => {
    const latest = findLatestBinding(name, index, { aliasScopes, namespaceScopes });
    const declared = findVisibleDeclarationScope(declarationBindings, name, index);
    if (declared && (!latest || (declared.end - declared.start) < (latest.end - latest.start))) {
      return declared;
    }
    if (latest) return { start: latest.start, end: latest.end };
    if (declared) return declared;
    return scopeRangeFor(tokens, matches, layout, index, 'var');
  };
  const declarationKindAt = (startIndex) => {
    const keyword = findDeclarationKeywordBefore(tokens, matches, startIndex);
    if (!keyword) return null;
    return keyword === 'var' ? 'var' : 'lexical';
  };
  const addImportedAlias = (name, value, pos) => {
    pushAlias(name, value, scopeRangeFor(tokens, matches, layout, pos, 'module'), pos);
  };
  const addImportedNamespace = (name, pos) => {
    pushNamespace(name, scopeRangeFor(tokens, matches, layout, pos, 'module'), pos);
  };
  const aliasStateMatches = (name, value, scope, pos) => {
    const latest = findLatestBinding(name, pos, { aliasScopes, namespaceScopes });
    return Boolean(latest && latest.kind === 'alias' && latest.value === value
      && latest.pos === pos && latest.start === scope.start && latest.end === scope.end);
  };
  const clearStateMatches = (name, scope, pos) => {
    const latest = findLatestBinding(name, pos, { aliasScopes, namespaceScopes });
    return Boolean(latest && latest.kind === 'clear'
      && latest.pos === pos && latest.start === scope.start && latest.end === scope.end);
  };
  const collectBinding = (j) => {
    if (tokens[j]?.type === 'ident') {
      nonTestBindings.push(tokens[j].value);
      j += 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === ',') j += 1;
    }
    if (tokens[j]?.type === 'punct' && tokens[j].value === '*') {
      if (tokens[j + 1]?.type === 'ident' && tokens[j + 1].value === 'as'
          && tokens[j + 2]?.type === 'ident') {
        nonTestBindings.push(tokens[j + 2].value);
      }
      return;
    }
    if (tokens[j]?.type === 'punct' && tokens[j].value === '{') {
      const close = matches.get(j);
      if (close === undefined) return;
      let k = j + 1;
      while (k < close) {
        if (tokens[k]?.type === 'ident' || tokens[k]?.type === 'string') {
          let local = tokens[k].type === 'string'
            ? (staticStringValue(tokens[k]) ?? tokens[k].value)
            : tokens[k].value;
          let m = k + 1;
          if (tokens[m]?.type === 'ident' && tokens[m].value === 'as'
              && tokens[m + 1]?.type === 'ident') {
            local = tokens[m + 1].value;
            m += 2;
          }
          if (tokens[k].type === 'ident' || (tokens[m - 1]?.type === 'ident' && local !== tokens[k].value)) {
            nonTestBindings.push(local);
          }
          k = m;
          if (tokens[k]?.type === 'punct' && tokens[k].value === ',') k += 1;
          continue;
        }
        k += 1;
      }
    }
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (!(tokens[i]?.type === 'ident' && tokens[i].value === 'import' && !isPropertyAccessAt(tokens, i))) continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (next.type === 'punct' && (next.value === '(' || next.value === '.')) continue;
    if (next.type === 'string') continue;
    let fromIndex = -1;
    for (let k = i + 1; k < tokens.length; k += 1) {
      const token = tokens[k];
      if (token.type === 'punct' && token.value === ';') break;
      if (k > i + 1 && token.type === 'ident' && !isPropertyAccessAt(tokens, k)
          && ['import', 'export', 'const', 'let', 'var', 'function', 'class'].includes(token.value)) break;
      if (token.type === 'ident' && token.value === 'from' && !isPropertyAccessAt(tokens, k)
          && tokens[k + 1]?.type === 'string') {
        fromIndex = k;
        break;
      }
    }
    if (fromIndex < 0) continue;
    let j = i + 1;
    if (tokens[j]?.type === 'ident' && tokens[j].value === 'source'
        && tokens[j + 1]?.type === 'ident'
        && tokens[j + 2]?.type === 'ident' && tokens[j + 2].value === 'from'
        && j + 2 === fromIndex) {
      j += 1;
    }
    if (!isNodeTestModuleSpecifier(tokens[fromIndex + 1])) {
      collectBinding(j);
      continue;
    }
    if (tokens[j]?.type === 'ident') {
      addImportedAlias(tokens[j].value, 'test', i);
      j += 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === ',') j += 1;
    }
    if (tokens[j]?.type === 'punct' && tokens[j].value === '*') {
      if (tokens[j + 1]?.type === 'ident' && tokens[j + 1].value === 'as'
          && tokens[j + 2]?.type === 'ident') {
        addImportedNamespace(tokens[j + 2].value, i);
      }
      continue;
    }
    if (tokens[j]?.type === 'punct' && tokens[j].value === '{') {
      const close = matches.get(j);
      if (close === undefined || close >= fromIndex) continue;
      let k = j + 1;
      while (k < close) {
        if (tokens[k]?.type === 'ident' || tokens[k]?.type === 'string') {
          const original = tokens[k].type === 'string'
            ? (staticStringValue(tokens[k]) ?? tokens[k].value)
            : tokens[k].value;
          let local = original;
          let m = k + 1;
          if (tokens[m]?.type === 'ident' && tokens[m].value === 'as'
              && tokens[m + 1]?.type === 'ident') {
            local = tokens[m + 1].value;
            m += 2;
          }
          if (TEST_CALLEES.has(original)) addImportedAlias(local, original, i);
          k = m;
          if (tokens[k]?.type === 'punct' && tokens[k].value === ',') k += 1;
          continue;
        }
        k += 1;
      }
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const requireInfo = requireCallInfo(tokens, matches, i);
    if (!requireInfo) continue;
    const patternEnd = patternEndForAssignedTestImport(tokens, matches, requireInfo.start, requireInfo.close, false);
    if (patternEnd < 0) continue;
    const pattern = tokens[patternEnd];
    const patternStart = matches.get(patternEnd) ?? patternEnd;
    const declKind = declarationKindAt(pattern?.type === 'ident' ? patternEnd : patternStart);
    const declScope = declKind
      ? scopeRangeFor(tokens, matches, layout, patternEnd, declKind)
      : null;
    if (pattern?.type === 'ident' && !isPropertyAccessAt(tokens, patternEnd)) {
      const callClose = requireInfo.close;
      const chain = propertyChainAfterModuleCall(tokens, matches, requireInfo.start, callClose);
      const pos = callClose;
      const scope = restrictWriteScope(declScope ?? scopeForWrite(pattern.value, pos), pos);
      if (!chain.saw) pushAlias(pattern.value, 'test', scope, pos);
      else if (chain.last !== null && TEST_CALLEES.has(chain.last)) {
        pushAlias(pattern.value, chain.last, scope, pos);
      }
      continue;
    }
    const callClose = requireInfo.close;
    collectDestructuredTestAliases(
      tokens, matches, patternEnd, aliases,
      (name, value) => pushAlias(
        name, value,
        restrictWriteScope(declScope ?? scopeForWrite(name, callClose), callClose),
        callClose,
      ),
      (name) => pushNamespace(
        name,
        restrictWriteScope(declScope ?? scopeForWrite(name, callClose), callClose),
        callClose,
      ),
    );
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isNodeTestImportCallIndex(tokens, matches, i)) continue;
    const patternEnd = patternEndForAssignedTestImport(tokens, matches, i, matches.get(i + 1), true);
    if (patternEnd < 0) continue;
    const pattern = tokens[patternEnd];
    const patternStart = matches.get(patternEnd) ?? patternEnd;
    const declKind = declarationKindAt(pattern?.type === 'ident' ? patternEnd : patternStart);
    const declScope = declKind
      ? scopeRangeFor(tokens, matches, layout, patternEnd, declKind)
      : null;
    if (pattern?.type === 'ident' && !isPropertyAccessAt(tokens, patternEnd)) {
      const callClose = matches.get(i + 1);
      const chain = callClose === undefined
        ? { saw: false, last: null }
        : propertyChainAfterModuleCall(tokens, matches, i, callClose);
      const pos = callClose ?? i;
      const scope = restrictWriteScope(declScope ?? scopeForWrite(pattern.value, pos), pos);
      if (!chain.saw) pushNamespace(pattern.value, scope, pos);
      else if (chain.last === 'only' || (chain.last !== null && TEST_CALLEES.has(chain.last))) {
        pushAlias(pattern.value, chain.last, scope, pos);
      }
      continue;
    }
    const callClose = matches.get(i + 1) ?? i;
    collectDestructuredTestAliases(
      tokens, matches, patternEnd, aliases,
      (name, value) => pushAlias(
        name, value,
        restrictWriteScope(declScope ?? scopeForWrite(name, callClose), callClose),
        callClose,
      ),
      (name) => pushNamespace(
        name,
        restrictWriteScope(declScope ?? scopeForWrite(name, callClose), callClose),
        callClose,
      ),
    );
  }
  const isRootShadowed = (start, name) => declarationBindings.some((binding) => binding.name === name
    && start >= binding.start && start < binding.end);
  const unwrapRhsRange = (raw) => unwrapGroupedRhsRange(tokens, matches, raw);
  const rhsAliasInfo = (start) => {
    const skippedCloses = new Set();
    let s = start;
    for (let guard = 0; guard < 100; guard += 1) {
      if (!(tokens[s]?.type === 'punct' && tokens[s].value === '('
          && isGroupingParen(tokens, s))) break;
      const close = matches.get(s);
      if (close === undefined) break;
      skippedCloses.add(close);
      s += 1;
    }
    const root = tokens[s];
    if (!(root?.type === 'ident' && !isPropertyAccessAt(tokens, s))) return null;
    if (tokens[s + 1]?.type === 'punct' && tokens[s + 1].value === '=') {
      return rhsAliasInfo(s + 2);
    }
    if (isRootShadowed(s, root.value)) return null;
    const binding = findLatestBinding(root.value, s, { aliasScopes, namespaceScopes });
    if (!binding || binding.kind === 'clear') return null;
    const chain = propertyChainAt(tokens, matches, s + 1, skippedCloses);
    if (chain.saw) {
      if (chain.last !== null && TEST_CALLEES.has(chain.last)) return { alias: chain.last };
      return { ignore: true };
    }
    if (binding.kind === 'namespace' || binding.namespace) return { namespace: true };
    if (binding.value) return { alias: binding.value };
    return null;
  };
  const knownValueBefore = (name, beforeIndex) => {
    const isArrowFunctionAt = (index) => {
      let k = index;
      if (tokens[k]?.type === 'ident' && tokens[k].value === 'async' && !isPropertyAccessAt(tokens, k)
          && !(tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '=>')) {
        k += 1;
      }
      if (tokens[k]?.type === 'punct' && tokens[k].value === '(') {
        const close = matches.get(k);
        return close !== undefined && tokens[close + 1]?.type === 'punct' && tokens[close + 1].value === '=>';
      }
      return tokens[k]?.type === 'ident'
        && tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === '=>';
    };
    const literalInfoAt = (startIndex) => {
      let at = startIndex;
      for (let guard = 0; guard < 100; guard += 1) {
        if (isArrowFunctionAt(at)) return { truthy: true, nullish: false };
        if (!(tokens[at]?.type === 'punct' && tokens[at].value === '('
            && isGroupingParen(tokens, at))) break;
        at += 1;
      }
      const token = tokens[at];
      if (!token) return null;
      if (token.type === 'number') {
        const value = Number(token.value.replace(/_/g, ''));
        if (!Number.isNaN(value)) return { truthy: Boolean(value), nullish: false };
        return null;
      }
      if (token.type === 'string') return { truthy: token.value.length > 0, nullish: false };
      if (token.type === 'template' && !token.hasInterpolation) {
        return { truthy: token.value.length > 0, nullish: false };
      }
      if (token.type === 'regex') return { truthy: true, nullish: false };
      if (token.type === 'ident' && !isPropertyAccessAt(tokens, at)) {
        if (token.value === 'true') return { truthy: true, nullish: false };
        if (token.value === 'false') return { truthy: false, nullish: false };
        if (token.value === 'null' || token.value === 'undefined') {
          return { truthy: false, nullish: true };
        }
        if (token.value === 'function' || token.value === 'class') {
          return { truthy: true, nullish: false };
        }
        if (token.value === 'async' && tokens[at + 1]?.type === 'ident'
            && tokens[at + 1].value === 'function') {
          return { truthy: true, nullish: false };
        }
      }
      if (isArrowFunctionAt(at)) return { truthy: true, nullish: false };
      if (token.type === 'punct' && (token.value === '{' || token.value === '[')) {
        return { truthy: true, nullish: false };
      }
      return null;
    };
    const findBinding = (targetIndex) => {
      let best = null;
      for (let k = 0; k < tokens.length; k += 1) {
        const token = tokens[k];
        if (!(token?.type === 'ident' && token.value === name && !isPropertyAccessAt(tokens, k))) continue;
        const prev = tokens[k - 1];
        if (!(prev?.type === 'ident' && ['let', 'const', 'var'].includes(prev.value)
            && !isPropertyAccessAt(tokens, k - 1))) continue;
        if (tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === ':') continue;
        const kind = prev.value === 'var' ? 'var' : 'lexical';
        const scope = scopeRangeFor(tokens, matches, layout, k, kind);
        if (k >= targetIndex || targetIndex < scope.start || targetIndex >= scope.end) continue;
        const length = scope.end - scope.start;
        if (!best || length < best.length
            || (length === best.length && k > best.k)) {
          best = { k, scope, length };
        }
      }
      return best;
    };
    const binding = findBinding(beforeIndex);
    if (!binding) return null;
    let info = null;
    let hasKnown = false;
    const afterName = tokens[binding.k + 1];
    if (afterName?.type === 'punct' && afterName.value === '=' && tokens[binding.k + 2]?.value !== '=') {
      const initial = literalInfoAt(binding.k + 2);
      if (initial) {
        info = initial;
        hasKnown = true;
      }
    } else if (!afterName
        || (afterName.type === 'punct' && (afterName.value === ';' || afterName.value === ',' || afterName.value === ')' || afterName.value === '}'))) {
      info = { truthy: false, nullish: true };
      hasKnown = true;
    }
    const assignmentAt = (j) => {
      const a = tokens[j + 1];
      const b = tokens[j + 2];
      const c = tokens[j + 3];
      if (a?.type === 'punct' && a.value === '=') {
        if (b?.type === 'punct' && b.value === '=') return null;
        return { kind: 'plain', rhsStart: j + 2 };
      }
      if (a?.type === 'punct' && b?.type === 'punct' && c?.type === 'punct'
          && c.value === '=') {
        if (a.value === '|' && b.value === '|') return { kind: 'or', rhsStart: j + 4 };
        if (a.value === '&' && b.value === '&') return { kind: 'and', rhsStart: j + 4 };
        if (a.value === '?' && b.value === '?') return { kind: 'nullish', rhsStart: j + 4 };
      }
      if (a?.type === 'punct' && ['+', '-', '*', '/', '%', '&', '|', '^', '<', '>'].includes(a.value)) {
        if (b?.type === 'punct' && b.value === '=') return { kind: 'unknown', rhsStart: j + 3 };
        if (a.value === '*' && b?.type === 'punct' && b.value === '*'
            && c?.type === 'punct' && c.value === '=') {
          return { kind: 'unknown', rhsStart: j + 4 };
        }
      }
      if (a?.type === 'punct' && (a.value === '++' || a.value === '--')) {
        return { kind: 'unknown', rhsStart: j + 2 };
      }
      if (b?.type === 'punct' && b.value === '=' && a?.type === 'punct'
          && ['+', '-', '*', '/', '%', '&', '|', '^', '<', '>'].includes(a.value)) {
        return { kind: 'unknown', rhsStart: j + 3 };
      }
      if (tokens[j - 1]?.type === 'punct' && (tokens[j - 1].value === '++' || tokens[j - 1].value === '--')) {
        return { kind: 'unknown', rhsStart: j + 1 };
      }
      return null;
    };
    const dominance = (j) => {
      let kind = 'dominates';
      for (const region of executionRegions) {
        if (j < region.start || j >= region.end) continue;
        if (beforeIndex >= region.start && beforeIndex < region.end) continue;
        if (region.kind === 'function') return 'defer';
        if (region.kind === 'conditional') kind = 'maybe';
      }
      return kind;
    };
    for (let j = binding.k + 1; j < beforeIndex; j += 1) {
      if (!(tokens[j]?.type === 'ident' && tokens[j].value === name
          && !isPropertyAccessAt(tokens, j))) continue;
      const op = assignmentAt(j);
      if (!op) continue;
      const declPrev = tokens[j - 1];
      if (declPrev?.type === 'ident' && ['let', 'const', 'var'].includes(declPrev.value)
          && !isPropertyAccessAt(tokens, j - 1)) continue;
      const visible = findBinding(j);
      if (!visible || visible.k !== binding.k) continue;
      const dominanceKind = dominance(j);
      if (dominanceKind === 'defer') continue;
      if (dominanceKind === 'maybe') {
        hasKnown = false;
        info = null;
        continue;
      }
      if (op.kind === 'plain') {
        const rhsInfo = literalInfoAt(op.rhsStart);
        if (rhsInfo) {
          info = rhsInfo;
          hasKnown = true;
        } else {
          hasKnown = false;
          info = null;
        }
      } else if (op.kind === 'or' || op.kind === 'and' || op.kind === 'nullish') {
        const rhsInfo = literalInfoAt(op.rhsStart);
        if (hasKnown && info && rhsInfo) {
          if (op.kind === 'or') info = info.truthy ? info : rhsInfo;
          else if (op.kind === 'and') info = info.truthy ? rhsInfo : info;
          else info = info.nullish ? rhsInfo : info;
          hasKnown = true;
        } else {
          hasKnown = false;
          info = null;
        }
      } else {
        hasKnown = false;
        info = null;
      }
    }
    return hasKnown ? info : null;
  };
  const isStatementLabelColonAt = (colonIndex) => {
    if (!(tokens[colonIndex]?.type === 'punct' && tokens[colonIndex].value === ':')) return false;
    const label = tokens[colonIndex - 1];
    if (!(label?.type === 'ident') || isPropertyAccessAt(tokens, colonIndex - 1)) return false;
    const braceOpen = layout.enclosingBrace[colonIndex];
    if (braceOpen >= 0 && tokens[braceOpen]?.braceKind === 'object') return false;
    const prev = tokens[colonIndex - 2];
    if (!prev) return true;
    if (prev.type === 'punct') {
      if (['{', '}', ';'].includes(prev.value)) return true;
      if (prev.value === ')' && prev.closesControl) return true;
      if (prev.value === ':' && isStatementLabelColonAt(colonIndex - 2)) return true;
    }
    if (prev.type === 'ident' && !isPropertyAccessAt(tokens, colonIndex - 2)
        && ['else', 'do'].includes(prev.value)) return true;
    if (typeof label.line === 'number' && typeof prev.line === 'number' && label.line > prev.line) return true;
    return false;
  };
  const isAssignmentTargetStatementStart = (targetStartIndex) => {
    const before = tokens[targetStartIndex - 1];
    if (!before) return true;
    const first = tokens[targetStartIndex];
    if (first && first.line > before.line
        && !lineContinuesExpression(tokens, targetStartIndex - 1, first)) return true;
    if (before.type === 'punct') {
      if ([';', '{', '}', ','].includes(before.value)) return true;
      if (before.value === '=') {
        const outer = tokens[targetStartIndex - 2];
        if (outer?.type === 'ident' && !isPropertyAccessAt(tokens, targetStartIndex - 2)) return true;
        if (outer?.type === 'punct' && (outer.value === ')' || outer.value === ']' || outer.value === '}')) return true;
        return false;
      }
      if (before.value === '(') {
        return isForHeaderOpen(tokens, targetStartIndex - 1)
          || isGroupingParen(tokens, targetStartIndex - 1);
      }
      if (before.value === ':' && isStatementLabelColonAt(targetStartIndex - 1)) return true;
      if (before.value === ')') {
        const open = matches.get(targetStartIndex - 1);
        if (open !== undefined) {
          const beforeOpen = tokens[open - 1];
          if (beforeOpen?.type === 'ident'
              && ['if', 'for', 'while', 'with', 'switch', 'catch'].includes(beforeOpen.value)) return true;
        }
      }
      return false;
    }
    if (before.type === 'ident' && !isPropertyAccessAt(tokens, targetStartIndex - 1)) {
      if (['const', 'let', 'var', 'else', 'do'].includes(before.value)) return true;
    }
    return false;
  };
  const assignmentOperatorAt = (eqIndex) => {
    if (!(tokens[eqIndex]?.type === 'punct' && tokens[eqIndex].value === '=')) return null;
    if (tokens[eqIndex + 1]?.type === 'punct' && tokens[eqIndex + 1].value === '=') return null;
    const p1 = tokens[eqIndex - 1];
    if (!p1) return { start: eqIndex, kind: 'plain' };
    if (p1.type !== 'punct') return { start: eqIndex, kind: 'plain' };
    const v1 = p1.value;
    const p2 = tokens[eqIndex - 2];
    const p3 = tokens[eqIndex - 3];
    if (v1 === '=' || v1 === '!') return null;
    if (v1 === '<' || v1 === '>') {
      if (p2?.type === 'punct' && p2.value === v1) {
        let start = eqIndex - 2;
        if (v1 === '>' && p3?.type === 'punct' && p3.value === '>') start = eqIndex - 3;
        return { start, kind: 'compound' };
      }
      return null;
    }
    if (v1 === '&' && p2?.type === 'punct' && p2.value === '&') return { start: eqIndex - 2, kind: 'and' };
    if (v1 === '|' && p2?.type === 'punct' && p2.value === '|') return { start: eqIndex - 2, kind: 'or' };
    if (v1 === '?' && p2?.type === 'punct' && p2.value === '?') return { start: eqIndex - 2, kind: 'nullish' };
    if (['+', '-', '*', '/', '%', '&', '|', '^'].includes(v1)) {
      let start = eqIndex - 1;
      if (v1 === '*' && p2?.type === 'punct' && p2.value === '*') start = eqIndex - 2;
      return { start, kind: 'compound' };
    }
    return { start: eqIndex, kind: 'plain' };
  };
  const rhsArrayAliasInfos = (rhsStart) => {
    if (!(tokens[rhsStart]?.type === 'punct' && tokens[rhsStart].value === '[')) return null;
    const close = matches.get(rhsStart);
    if (close === undefined) return null;
    const infos = [];
    let k = rhsStart + 1;
    while (k < close) {
      if (tokens[k]?.type === 'punct' && tokens[k].value === ',') {
        infos.push(null);
        k += 1;
        continue;
      }
      const segEnd = patternSegmentEnd(tokens, matches, k, close);
      if (segEnd <= k) {
        infos.push(null);
        k += 1;
      } else {
        if (tokens[k]?.type === 'punct' && tokens[k].value === '...') infos.push(null);
        else infos.push(rhsAliasInfo(k));
        k = segEnd;
      }
      if (tokens[k]?.type === 'punct' && tokens[k].value === ',') k += 1;
    }
    return infos;
  };
  for (let pass = 0; pass < 6; pass += 1) {
    if (pass > 0) {
      declarationBindings = collectShadowBindings(tokens, matches, {
        aliases, namespaces, aliasScopes, namespaceScopes,
      });
    }
    let changed = false;
    for (let i = 0; i < tokens.length; i += 1) {
      if (!(tokens[i]?.type === 'punct' && tokens[i].value === '=')) continue;
      const op = assignmentOperatorAt(i);
      if (!op) continue;
      const prev = tokens[op.start - 1];
      if (op.kind === 'plain' && prev?.type === 'punct' && (prev.value === '}' || prev.value === ']')) {
        const open = matches.get(op.start - 1);
        if (open === undefined) continue;
        const beforeOpen = tokens[open - 1];
        let patternContext = false;
        if (!beforeOpen) {
          patternContext = true;
        } else if (beforeOpen.type === 'punct') {
          if ([',', ';', '{', '}', '='].includes(beforeOpen.value)) {
            patternContext = true;
          } else if (beforeOpen.value === '(') {
            const parenIndex = open - 1;
            patternContext = isGroupingParen(tokens, parenIndex)
              || isForHeaderOpen(tokens, parenIndex);
          }
        } else if (beforeOpen.type === 'ident'
            && ['const', 'let', 'var'].includes(beforeOpen.value)) {
          patternContext = true;
        }
        if (!patternContext) continue;
        const isObjectPattern = prev.value === '}';
        const declKind = declarationKindAt(open);
        const declScope = declKind ? scopeRangeFor(tokens, matches, layout, i, declKind) : null;
        const info = rhsAliasInfo(i + 1);
        const names = [];
        collectPatternNames(tokens, matches, open, op.start - 1, names);
        const uniqueNames = [...new Set(names)];
        const assignAlias = (name, value) => {
          const scope = restrictAliasScope(declScope ?? scopeForWrite(name, i), i);
          if (!aliasStateMatches(name, value, scope, i)) {
            pushAlias(name, value, scope, i);
            changed = true;
          }
        };
        const assignNamespace = (name) => {
          const scope = restrictAliasScope(declScope ?? scopeForWrite(name, i), i);
          const latest = findLatestBinding(name, i, { aliasScopes, namespaceScopes });
          if (!(latest && latest.kind === 'namespace' && latest.pos === i
              && latest.start === scope.start && latest.end === scope.end)) {
            pushNamespace(name, scope, i);
            changed = true;
          }
        };
        const clearName = (name) => {
          const latest = findLatestBinding(name, i, { aliasScopes, namespaceScopes });
          if (!latest || (latest.kind === 'clear' && latest.pos === i)) return;
          const scope = restrictWriteScope(declScope ?? scopeForWrite(name, i), i);
          if (!clearStateMatches(name, scope, i)) {
            pushClear(name, scope, i);
            changed = true;
          }
        };
        let propagated = false;
        if (isObjectPattern || (tokens[open]?.type === 'punct' && tokens[open].value === '[')) {
          const handled = new Set();
          const rhsStart = i + 1;
          let rhsEnd;
          const rhsFirstToken = tokens[rhsStart];
          if (rhsFirstToken?.type === 'punct' && (rhsFirstToken.value === '[' || rhsFirstToken.value === '{')) {
            const rhsClose = matches.get(rhsStart);
            rhsEnd = rhsClose === undefined ? rhsStart + 1 : rhsClose + 1;
          } else {
            let probe = rhsStart;
            while (probe < tokens.length) {
              const token = tokens[probe];
              if (token?.type === 'punct' && (token.value === ';' || token.value === ',')) break;
              if (token?.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
                const close = matches.get(probe);
                if (close === undefined) break;
                probe = close + 1;
                continue;
              }
              probe += 1;
            }
            rhsEnd = probe;
          }
          const assignFromTestObject = (patternStart, patternClose, depth) => {
            if (depth > 12) return;
            for (const entry of parseObjectPatternEntries(tokens, matches, patternStart, patternClose)) {
              if (entry.rest) {
                const restSeg = trimPatternDefaultSegment(tokens, matches, entry.valueSegment);
                if (restSeg && restSeg.end === restSeg.start + 1) {
                  const restToken = tokens[restSeg.start];
                  if (restToken?.type === 'ident' && !isPropertyAccessAt(tokens, restSeg.start)) {
                    assignNamespace(restToken.value);
                    handled.add(restToken.value);
                  }
                }
                continue;
              }
              if (entry.key === null) continue;
              const valueSeg = trimPatternDefaultSegment(tokens, matches, entry.valueSegment);
              if (!valueSeg || valueSeg.end <= valueSeg.start) continue;
              const valueFirst = tokens[valueSeg.start];
              if (valueFirst?.type === 'punct' && valueFirst.value === '{') {
                const nestedClose = matches.get(valueSeg.start);
                if (nestedClose !== undefined && nestedClose <= valueSeg.end) {
                  assignFromTestObject(valueSeg.start, nestedClose, depth + 1);
                }
              } else if (valueFirst?.type === 'ident' && valueSeg.end === valueSeg.start + 1
                  && !isPropertyAccessAt(tokens, valueSeg.start)) {
                if (TEST_CALLEES.has(entry.key)) {
                  assignAlias(valueFirst.value, entry.key);
                  handled.add(valueFirst.value);
                }
              }
            }
          };
          const propagateSegment = (lhsRaw, rhsRaw, depth = 0) => {
            if (!lhsRaw || !rhsRaw || depth > 12) return;
            const lhsSeg = trimPatternDefaultSegment(tokens, matches, lhsRaw);
            if (!lhsSeg || lhsSeg.end <= lhsSeg.start) return;
            let rhsSeg = unwrapRhsRange(rhsRaw);
            if (depth > 0) {
              const trimmedRhs = trimPatternDefaultSegment(tokens, matches, rhsSeg);
              if (trimmedRhs && trimmedRhs.end > trimmedRhs.start) rhsSeg = unwrapRhsRange(trimmedRhs);
            }
            const first = tokens[lhsSeg.start];
            if (first?.type === 'punct' && first.value === '...') return;
            if (first?.type === 'punct' && first.value === '[') {
              const lhsClose = matches.get(lhsSeg.start);
              if (lhsClose === undefined) return;
              if (tokens[rhsSeg.start]?.type === 'punct' && tokens[rhsSeg.start].value === '[') {
                const rhsClose = matches.get(rhsSeg.start);
                if (rhsClose === undefined || rhsClose >= rhsSeg.end) return;
                const lhsEls = splitCommaSegments(tokens, matches, lhsSeg.start, lhsClose);
                const rhsEls = splitCommaSegments(tokens, matches, rhsSeg.start, rhsClose);
                for (let idx = 0; idx < lhsEls.length; idx += 1) {
                  if (lhsEls[idx] && rhsEls[idx]) propagateSegment(lhsEls[idx], rhsEls[idx], depth + 1);
                }
              }
              return;
            }
            if (first?.type === 'punct' && first.value === '{') {
              const lhsClose = matches.get(lhsSeg.start);
              if (lhsClose === undefined) return;
              if (tokens[rhsSeg.start]?.type === 'punct' && tokens[rhsSeg.start].value === '{') {
                const rhsClose = matches.get(rhsSeg.start);
                if (rhsClose === undefined || rhsClose >= rhsSeg.end) return;
                const rhsEntries = parseObjectLiteralEntries(tokens, matches, rhsSeg.start, rhsClose);
                for (const entry of parseObjectPatternEntries(tokens, matches, lhsSeg.start, lhsClose)) {
                  if (entry.rest || entry.key === null) continue;
                  const rhsValue = rhsEntries.get(entry.key);
                  if (rhsValue) propagateSegment(entry.valueSegment, rhsValue, depth + 1);
                }
                return;
              }
              const rhsInfo = rhsAliasInfo(rhsSeg.start);
              const testObject = (rhsInfo && !rhsInfo.ignore)
                || isNodeTestRequireRhs(tokens, matches, rhsSeg.start)
                || isNodeTestAwaitedImportRhs(tokens, matches, rhsSeg.start);
              if (testObject) assignFromTestObject(lhsSeg.start, lhsClose, depth + 1);
              return;
            }
            if (first?.type === 'ident' && lhsSeg.end === lhsSeg.start + 1
                && !isPropertyAccessAt(tokens, lhsSeg.start)) {
              const name = first.value;
              const info = rhsAliasInfo(rhsSeg.start);
              if (info && !info.ignore) {
                if (info.alias) {
                  assignAlias(name, info.alias);
                  handled.add(name);
                } else if (info.namespace) {
                  assignNamespace(name);
                  handled.add(name);
                }
              }
            }
          };
          propagateSegment({ start: open, end: op.start - 1 }, { start: rhsStart, end: rhsEnd });
          for (const name of uniqueNames) {
            if (!handled.has(name)) clearName(name);
          }
          propagated = true;
        }
        if (!propagated) {
          for (const name of uniqueNames) clearName(name);
        }
        continue;
      }
      let lhsIndex = -1;
      let targetStartIndex = -1;
      if (prev?.type === 'ident' && !isPropertyAccessAt(tokens, op.start - 1)) {
        lhsIndex = op.start - 1;
        targetStartIndex = lhsIndex;
      } else if (prev?.type === 'punct' && prev.value === ')') {
        const unwrapped = unwrapGroupedIdentEnd(tokens, matches, op.start - 1);
        if (unwrapped >= 0 && tokens[unwrapped]?.type === 'ident'
            && !isPropertyAccessAt(tokens, unwrapped)) {
          lhsIndex = unwrapped;
          targetStartIndex = matches.get(op.start - 1) ?? unwrapped;
        }
      }
      if (lhsIndex < 0 || !isAssignmentTargetStatementStart(targetStartIndex)) continue;
      const lhs = tokens[lhsIndex].value;
      const declKind = op.kind === 'plain' && lhsIndex === op.start - 1 ? declarationKindAt(lhsIndex) : null;
      const declScope = declKind ? scopeRangeFor(tokens, matches, layout, i, declKind) : null;
      const targetScope = () => {
        const base = declScope ?? scopeForWrite(lhs, i);
        return op.kind === 'or' || op.kind === 'nullish'
          ? restrictWriteScope(base, i)
          : restrictAliasScope(base, i);
      };
      const info = op.kind === 'compound' ? null : rhsAliasInfo(i + 1);
      const latest = findLatestBinding(lhs, i, { aliasScopes, namespaceScopes });
      if (op.kind === 'and' && !(latest && (latest.kind === 'alias' || latest.kind === 'namespace'))) {
        const current = knownValueBefore(lhs, lhsIndex);
        if (current && !current.truthy) continue;
      }
      if (op.kind === 'or' || op.kind === 'nullish') {
        if (latest && (latest.kind === 'alias' || latest.kind === 'namespace')) continue;
        const current = knownValueBefore(lhs, lhsIndex);
        if (current) {
          const rhsMayRun = op.kind === 'or' ? !current.truthy : current.nullish;
          if (!rhsMayRun) continue;
        }
        if (info && !info.ignore) {
          const scope = targetScope();
          if (info.namespace) {
            if (!(latest && latest.kind === 'namespace' && latest.pos === i
                && latest.start === scope.start && latest.end === scope.end)) {
              pushNamespace(lhs, scope, i);
              changed = true;
            }
          } else if (info.alias) {
            if (!aliasStateMatches(lhs, info.alias, scope, i)) {
              pushAlias(lhs, info.alias, scope, i);
              changed = true;
            }
          }
        }
        continue;
      }
      if (info && !info.ignore) {
        if (info.namespace) {
          const scope = targetScope();
          if (!(latest && latest.kind === 'namespace' && latest.pos === i
              && latest.start === scope.start && latest.end === scope.end)) {
            pushNamespace(lhs, scope, i);
            changed = true;
          }
        } else if (info.alias) {
          const scope = targetScope();
          if (!aliasStateMatches(lhs, info.alias, scope, i)) {
            pushAlias(lhs, info.alias, scope, i);
            changed = true;
          }
        }
      } else {
        if (latest && !(latest.kind === 'clear' && latest.pos === i)) {
          const scope = restrictWriteScope(declScope ?? scopeForWrite(lhs, i), i);
          if (!clearStateMatches(lhs, scope, i)) {
            pushClear(lhs, scope, i);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }
  return {
    namespaces, namespaceScopes, aliases, aliasScopes, contextScopes: [], nonTestBindings,
  };
}

function firstParamName(tokens, matches, start, end) {
  let k = start;
  while (k < end) {
    const token = tokens[k];
    if (token.type === 'punct' && token.value === '...') {
      k += 1;
      continue;
    }
    if (token.type === 'ident') return token.value;
    if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(k);
      if (close !== undefined && close < end) {
        k = close + 1;
        if (tokens[k]?.type === 'punct' && tokens[k].value === ',') return null;
        continue;
      }
      return null;
    }
    if (token.type === 'punct' && token.value === ',') return null;
    k += 1;
  }
  return null;
}

function patternSegmentEnd(tokens, matches, start, end) {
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
    if (token.type === 'punct' && token.value === ',') return i;
    i += 1;
  }
  return end;
}

function collectPatternNames(tokens, matches, start, end, names) {
  if (start >= end) return;
  let i = start;
  const first = tokens[i];
  if (first.type === 'punct' && first.value === '...') {
    collectPatternNames(tokens, matches, i + 1, end, names);
    return;
  }
  if (first.type === 'ident') {
    names.push(first.value);
    return;
  }
  if (first.type === 'punct' && first.value === '{') {
    const close = matches.get(i);
    if (close === undefined || close > end) return;
    let k = i + 1;
    while (k < close) {
      if (tokens[k].type === 'punct' && tokens[k].value === ',') {
        k += 1;
        continue;
      }
      if (tokens[k].type === 'punct' && tokens[k].value === '...') {
        const segEnd = patternSegmentEnd(tokens, matches, k + 1, close);
        collectPatternNames(tokens, matches, k + 1, segEnd, names);
        k = segEnd;
        continue;
      }
      if (tokens[k].type === 'punct' && tokens[k].value === '[') {
        const keyClose = matches.get(k);
        if (keyClose === undefined || keyClose >= close) break;
        k = keyClose + 1;
        if (tokens[k]?.type === 'punct' && tokens[k].value === ':') {
          const segEnd = patternSegmentEnd(tokens, matches, k + 1, close);
          collectPatternNames(tokens, matches, k + 1, segEnd, names);
          k = segEnd;
        }
        continue;
      }
      if (tokens[k].type === 'ident' || tokens[k].type === 'string' || tokens[k].type === 'number') {
        if (tokens[k + 1]?.type === 'punct' && tokens[k + 1].value === ':') {
          const segEnd = patternSegmentEnd(tokens, matches, k + 2, close);
          collectPatternNames(tokens, matches, k + 2, segEnd, names);
          k = segEnd;
          continue;
        }
        if (tokens[k].type === 'ident') names.push(tokens[k].value);
        k = patternSegmentEnd(tokens, matches, k + 1, close);
        continue;
      }
      k += 1;
    }
    return;
  }
  if (first.type === 'punct' && first.value === '[') {
    const close = matches.get(i);
    if (close === undefined || close > end) return;
    let k = i + 1;
    while (k < close) {
      const segEnd = patternSegmentEnd(tokens, matches, k, close);
      if (segEnd > k) collectPatternNames(tokens, matches, k, segEnd, names);
      k = segEnd + 1;
    }
  }
}

function collectParamListNames(tokens, matches, start, end, names) {
  let k = start;
  while (k < end) {
    if (tokens[k]?.type === 'punct' && tokens[k].value === ',') {
      k += 1;
      continue;
    }
    let segEnd = k;
    while (segEnd < end) {
      const token = tokens[segEnd];
      if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
        const close = matches.get(segEnd);
        if (close !== undefined && close < end) {
          segEnd = close + 1;
          continue;
        }
      }
      if (token.type === 'punct' && token.value === ',') break;
      segEnd += 1;
    }
    collectPatternNames(tokens, matches, k, segEnd, names);
    k = segEnd;
    if (tokens[k]?.type === 'punct' && tokens[k].value === ',') k += 1;
  }
}

const CONTINUATION_LEFT_PUNCT = new Set([
  '.', '?', ':', ',', '=', '+', '-', '*', '/', '%', '<', '>', '&', '|', '^',
  '=>', '!', '~', '${',
]);
const CONTINUATION_LEFT_KEYWORDS = new Set([
  'in', 'instanceof', 'new', 'typeof', 'void', 'delete',
]);
const CONTINUATION_START_PUNCT = new Set([
  '.', '?', ':', '(', '[', '=', '+', '-', '*', '/', '%', '<', '>', '&', '|', '^', '${',
]);

function lineContinuesExpression(tokens, prevIndex, next) {
  const prev = tokens[prevIndex];
  if (!prev || !next) return false;
  if (prev.type === 'punct' && CONTINUATION_LEFT_PUNCT.has(prev.value)) return true;
  if (prev.type === 'ident' && !isPropertyAccessAt(tokens, prevIndex)) {
    if (prev.value === 'await' || prev.value === 'yield') return Boolean(prev.isKeyword);
    if (CONTINUATION_LEFT_KEYWORDS.has(prev.value)) return true;
  }
  if (next.type === 'template') return true;
  if (next.type === 'punct' && CONTINUATION_START_PUNCT.has(next.value)) return true;
  return Boolean(next.type === 'ident' && (next.value === 'in' || next.value === 'instanceof'));
}

function conciseArrowBodyEnd(tokens, matches, start) {
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i];
    if (i > start && token.line > tokens[i - 1].line
        && !lineContinuesExpression(tokens, i - 1, token)) {
      return i;
    }
    if (token.type === 'punct' && token.value === '${' && Number.isInteger(token.interpEnd)) {
      i = Math.max(i + 1, token.interpEnd);
      continue;
    }
    if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(i);
      if (close !== undefined) {
        i = close + 1;
        continue;
      }
    }
    if (token.type === 'punct' && (token.value === ',' || token.value === ';'
        || token.value === ')' || token.value === ']' || token.value === '}')) {
      return i;
    }
    i += 1;
  }
  return tokens.length;
}

function statementBodyEnd(tokens, matches, start, limit = tokens.length) {
  if (start >= limit) return limit;
  const token = tokens[start];
  if (token.type === 'punct' && token.value === '{') {
    const close = matches.get(start);
    return close !== undefined && close < limit ? close + 1 : limit;
  }
  if (token.type === 'ident' && !isPropertyAccessAt(tokens, start)) {
    const value = token.value;
    if (value === 'if' && tokens[start + 1]?.type === 'punct' && tokens[start + 1].value === '(') {
      const close = matches.get(start + 1);
      if (close !== undefined && close + 1 < limit) {
        let end = statementBodyEnd(tokens, matches, close + 1, limit);
        if (tokens[end]?.type === 'ident' && tokens[end].value === 'else') {
          end = statementBodyEnd(tokens, matches, end + 1, limit);
        }
        return end;
      }
    }
    if (['for', 'while', 'with', 'switch'].includes(value)) {
      let open = start + 1;
      if (value === 'for' && tokens[open]?.type === 'ident' && tokens[open].value === 'await') open += 1;
      if (tokens[open]?.type === 'punct' && tokens[open].value === '(') {
        const close = matches.get(open);
        if (close !== undefined && close + 1 < limit) {
          if (value === 'switch') {
            const body = close + 1;
            if (tokens[body]?.type === 'punct' && tokens[body].value === '{') {
              const end = matches.get(body);
              return end !== undefined && end < limit ? end + 1 : limit;
            }
          }
          return statementBodyEnd(tokens, matches, close + 1, limit);
        }
      }
    }
    if (value === 'do') {
      const end = statementBodyEnd(tokens, matches, start + 1, limit);
      if (tokens[end]?.type === 'ident' && tokens[end].value === 'while'
          && tokens[end + 1]?.type === 'punct' && tokens[end + 1].value === '(') {
        const close = matches.get(end + 1);
        if (close !== undefined) {
          let after = close + 1;
          if (tokens[after]?.type === 'punct' && tokens[after].value === ';') after += 1;
          return after;
        }
      }
      return end;
    }
    if (value === 'try') {
      let i = start + 1;
      if (tokens[i]?.type === 'punct' && tokens[i].value === '{') {
        const close = matches.get(i);
        if (close === undefined || close >= limit) return limit;
        i = close + 1;
      }
      while (i < limit) {
        const kw = tokens[i];
        if (kw?.type === 'ident' && kw.value === 'catch') {
          let open = i + 1;
          if (tokens[open]?.type === 'punct' && tokens[open].value === '(') {
            const close = matches.get(open);
            if (close === undefined) return limit;
            open = close + 1;
          }
          if (tokens[open]?.type === 'punct' && tokens[open].value === '{') {
            const close = matches.get(open);
            if (close === undefined) return limit;
            i = close + 1;
            continue;
          }
          return limit;
        }
        if (kw?.type === 'ident' && kw.value === 'finally'
            && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
          const close = matches.get(i + 1);
          if (close === undefined) return limit;
          i = close + 1;
          continue;
        }
        break;
      }
      return i;
    }
    if (value === 'function' || value === 'class'
        || (value === 'async' && tokens[start + 1]?.type === 'ident' && tokens[start + 1].value === 'function')) {
      let i = start;
      while (i < limit) {
        const t = tokens[i];
        if (t.type === 'punct' && (t.value === '(' || t.value === '[')) {
          const close = matches.get(i);
          if (close !== undefined) {
            i = close + 1;
            continue;
          }
        }
        if (t.type === 'punct' && t.value === '{') {
          const close = matches.get(i);
          return close !== undefined && close < limit ? close + 1 : limit;
        }
        i += 1;
      }
      return limit;
    }
  }
  let i = start;
  while (i < limit) {
    const t = tokens[i];
    if (i > start && t.line > tokens[i - 1].line
        && !lineContinuesExpression(tokens, i - 1, t)) {
      return i;
    }
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
      const close = matches.get(i);
      if (close !== undefined && close < limit) {
        i = close + 1;
        continue;
      }
    }
    if (t.type === 'punct' && (t.value === ';' || t.value === ')' || t.value === ']' || t.value === '}')) {
      return t.value === ';' ? i + 1 : i;
    }
    i += 1;
  }
  return limit;
}

function isForHeaderOpen(tokens, openParen) {
  let k = openParen - 1;
  if (tokens[k]?.type === 'ident' && tokens[k].value === 'await') k -= 1;
  return tokens[k]?.type === 'ident' && tokens[k].value === 'for';
}

function collectShadowBindings(tokens, matches, helpers) {
  const bindings = [];
  const functionBodies = new Set();
  const enclosingBrace = new Array(tokens.length).fill(-1);
  const enclosingParen = new Array(tokens.length).fill(-1);
  const braceStack = [];
  const parenStack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'punct' && (token.value === '}' || token.value === ')')) {
      if (token.value === '}') braceStack.pop();
      else parenStack.pop();
    }
    enclosingBrace[i] = braceStack.length ? braceStack[braceStack.length - 1] : -1;
    enclosingParen[i] = parenStack.length ? parenStack[parenStack.length - 1] : -1;
    if (token.type === 'punct' && token.value === '{') braceStack.push(i);
    if (token.type === 'punct' && token.value === '(') parenStack.push(i);
  }
  const addNames = (names, scopeStart, scopeEnd, kind) => {
    for (const name of names) bindings.push({ name, start: scopeStart, end: scopeEnd, kind });
  };
  const addPattern = (start, end, scopeStart, scopeEnd, kind = 'param') => {
    const names = [];
    collectPatternNames(tokens, matches, start, end, names);
    addNames(names, scopeStart, scopeEnd, kind);
  };
  const addParamList = (start, end, scopeStart, scopeEnd, kind = 'param') => {
    const names = [];
    collectParamListNames(tokens, matches, start, end, names);
    addNames(names, scopeStart, scopeEnd, kind);
  };
  const isMethodContext = (openParen) => {
    const prev = tokens[openParen - 1];
    if (prev?.type === 'punct' && prev.value === ']') {
      const bracketOpen = matches.get(openParen - 1);
      if (bracketOpen === undefined) return false;
      const beforeBracket = tokens[bracketOpen - 1];
      if (beforeBracket?.type === 'ident'
          && (beforeBracket.value === 'function' || beforeBracket.value === 'extends')) return false;
      return true;
    }
    if (!prev || !['ident', 'string', 'number'].includes(prev.type)) return false;
    const nameIdx = openParen - 1;
    let beforeNameIdx = nameIdx - 1;
    if (prev.type === 'ident' && tokens[nameIdx - 1]?.type === 'punct' && tokens[nameIdx - 1].value === '#') {
      beforeNameIdx = nameIdx - 2;
    } else if (prev.type === 'ident' && isPropertyAccessAt(tokens, nameIdx)) {
      return false;
    }
    const before = tokens[beforeNameIdx];
    if (prev.type === 'ident' && prev.value === 'function') return false;
    if (prev.type === 'ident' && prev.value === 'await' && before?.type === 'ident' && before.value === 'for') return false;
    if (before?.type === 'ident' && before.value === 'extends') return false;
    if (before?.type === 'ident' && before.value === 'function') return false;
    if (before?.type === 'punct' && before.value === '*' && tokens[beforeNameIdx - 1]?.value === 'function') return false;
    if (before?.type === 'ident' && before.value === 'new') return false;
    return true;
  };
  const isStaticBlockOpen = (openIndex) => {
    const prevIndex = openIndex - 1;
    const prev = tokens[prevIndex];
    if (!(prev?.type === 'ident' && prev.value === 'static' && !isPropertyAccessAt(tokens, prevIndex))) return false;
    const parentIndex = enclosingBrace[openIndex];
    const parent = tokens[parentIndex];
    return Boolean(parent?.type === 'punct' && parent.value === '{'
      && (parent.braceKind === 'class-decl' || parent.braceKind === 'class-expr'));
  };
  const isUsingDeclarationAt = (index) => {
    const token = tokens[index];
    if (!(token?.type === 'ident' && token.value === 'using' && !isPropertyAccessAt(tokens, index))) return false;
    const next = tokens[index + 1];
    if (!(next?.type === 'ident') || ['in', 'instanceof', 'of'].includes(next.value)
        || isPropertyAccessAt(tokens, index + 1)) return false;
    const after = tokens[index + 2];
    if (after?.type === 'punct' && after.value === '=') return true;
    return Boolean(after?.type === 'ident' && after.value === 'of'
      && enclosingParen[index] >= 0 && isForHeaderOpen(tokens, enclosingParen[index]));
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.type === 'punct' && tokens[i].value === '{' && isStaticBlockOpen(i)) functionBodies.add(i);
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'punct' && token.value === '(') {
      const pClose = matches.get(i);
      if (pClose === undefined) continue;
      const bodyOpen = pClose + 1;
      const parentBrace = tokens[enclosingBrace[i]];
      const inMethodContainer = parentBrace?.type === 'punct' && parentBrace.value === '{'
        && ['object', 'class-decl', 'class-expr'].includes(parentBrace.braceKind);
      if (inMethodContainer && tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{'
          && isMethodContext(i)) {
        const bodyClose = matches.get(bodyOpen);
        if (bodyClose !== undefined) {
          functionBodies.add(bodyOpen);
          addParamList(i + 1, pClose, i, bodyClose);
        }
      }
      continue;
    }
    if (token.type === 'punct' && token.value === '=>') {
      const prev = tokens[i - 1];
      const names = [];
      if (prev?.type === 'ident') {
        names.push(prev.value);
      } else if (prev?.type === 'punct' && prev.value === ')' && Number.isInteger(prev.openIndex)) {
        collectParamListNames(tokens, matches, prev.openIndex + 1, i - 1, names);
      } else {
        continue;
      }
      const bodyStart = i + 1;
      let bodyEnd;
      if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{') {
        const bodyClose = matches.get(bodyStart);
        if (bodyClose === undefined) continue;
        functionBodies.add(bodyStart);
        bodyEnd = bodyClose;
      } else {
        bodyEnd = conciseArrowBodyEnd(tokens, matches, bodyStart);
      }
      const paramStart = prev?.type === 'ident'
        ? i - 1
        : (Number.isInteger(prev?.openIndex) ? prev.openIndex : bodyStart);
      addNames(names, paramStart, bodyEnd, 'param');
      continue;
    }
    if (token.type !== 'ident' || isPropertyAccessAt(tokens, i)) continue;
    if (token.value === 'function') {
      let j = i + 1;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
      let functionName = null;
      if (tokens[j]?.type === 'ident') {
        functionName = tokens[j].value;
        j += 1;
      }
      if (!(tokens[j]?.type === 'punct' && tokens[j].value === '(')) continue;
      const pClose = matches.get(j);
      if (pClose === undefined) continue;
      const bodyOpen = pClose + 1;
      if (!(tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{')) continue;
      const bodyClose = matches.get(bodyOpen);
      if (bodyClose === undefined) continue;
      functionBodies.add(bodyOpen);
      addParamList(j + 1, pClose, j, bodyClose);
      if (functionName) {
        if (token.declaration) {
          const enclosing = enclosingBrace[i];
          const scopeStart = enclosing >= 0 ? enclosing : 0;
          const scopeEnd = enclosing >= 0 ? (matches.get(enclosing) ?? tokens.length) : tokens.length;
          addNames([functionName], scopeStart, scopeEnd, 'function');
        } else {
          addNames([functionName], j, bodyClose, 'function');
        }
      }
      continue;
    }
    if (token.value === 'class' && !token.classMemberName) {
      const nameToken = tokens[i + 1];
      if (!(nameToken?.type === 'ident') || nameToken.value === 'extends') continue;
      let bodyOpen = -1;
      let bodyClose = -1;
      for (let b = i + 1; b < tokens.length; b += 1) {
        const candidate = tokens[b];
        if (candidate.type === 'punct' && candidate.value === '{'
            && (candidate.braceKind === 'class-decl' || candidate.braceKind === 'class-expr')) {
          const close = matches.get(b);
          if (close !== undefined && tokens[close]?.braceOwnerIndex === i) {
            bodyOpen = b;
            bodyClose = close;
            break;
          }
        }
      }
      if (bodyOpen < 0 || bodyClose < 0) continue;
      if (token.declaration) {
        const enclosing = enclosingBrace[i];
        const scopeStart = enclosing >= 0 ? enclosing : 0;
        const scopeEnd = enclosing >= 0 ? (matches.get(enclosing) ?? tokens.length) : tokens.length;
        addNames([nameToken.value], scopeStart, scopeEnd, 'class');
      } else {
        addNames([nameToken.value], bodyOpen, bodyClose, 'class');
      }
      continue;
    }
    if (token.value === 'catch' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
      const pClose = matches.get(i + 1);
      if (pClose === undefined) continue;
      const bodyOpen = pClose + 1;
      if (!(tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{')) continue;
      const bodyClose = matches.get(bodyOpen);
      if (bodyClose !== undefined) addPattern(i + 2, pClose, bodyOpen, bodyClose);
      continue;
    }
    const isUsing = isUsingDeclarationAt(i);
    if (token.value === 'const' || token.value === 'let' || token.value === 'var' || isUsing) {
      let scopeStart;
      let scopeEnd;
      let kind = 'lexical';
      if (token.value === 'var') {
        kind = 'var';
        let functionOpen = -1;
        for (let b = enclosingBrace[i]; b >= 0; b = enclosingBrace[b]) {
          if (functionBodies.has(b)) {
            functionOpen = b;
            break;
          }
        }
        scopeStart = functionOpen >= 0 ? functionOpen : 0;
        scopeEnd = functionOpen >= 0 ? (matches.get(functionOpen) ?? tokens.length) : tokens.length;
      } else if (enclosingParen[i] >= 0 && isForHeaderOpen(tokens, enclosingParen[i])) {
        const headerOpen = enclosingParen[i];
        const headerClose = matches.get(headerOpen) ?? headerOpen;
        const bodyStart = headerClose + 1;
        scopeStart = headerOpen + 1;
        if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{') {
          scopeEnd = matches.get(bodyStart) ?? bodyStart;
        } else {
          scopeEnd = statementBodyEnd(tokens, matches, bodyStart);
        }
      } else {
        const enclosing = enclosingBrace[i];
        scopeStart = enclosing >= 0 ? enclosing : 0;
        scopeEnd = enclosing >= 0 ? (matches.get(enclosing) ?? tokens.length) : tokens.length;
      }
      let k = i + 1;
      while (k < tokens.length) {
        const declStart = k;
        let pEnd = k;
        while (pEnd < tokens.length) {
          const t = tokens[pEnd];
          if (t.type === 'punct' && (t.value === '=' || t.value === ',' || t.value === ';')) break;
          if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
            const close = matches.get(pEnd);
            if (close === undefined) break;
            pEnd = close + 1;
            continue;
          }
          if (t.type === 'punct' && (t.value === ')' || t.value === '}')) break;
          pEnd += 1;
        }
        const isNodeTestBinding = tokens[pEnd]?.type === 'punct' && tokens[pEnd].value === '='
          && (isNodeTestRequireRhs(tokens, matches, pEnd + 1)
            || isNodeTestAwaitedImportRhs(tokens, matches, pEnd + 1)
            || isKnownTestAliasRhs(tokens, matches, pEnd + 1, helpers));
        const simpleIdentBinding = pEnd === declStart + 1 && tokens[declStart]?.type === 'ident';
        const laterKnownTestAlias = simpleIdentBinding && !isNodeTestBinding
          && hasKnownTestAliasAssignment(tokens, matches, tokens[declStart].value, pEnd + 1, scopeEnd, helpers);
        let q = pEnd;
        while (q < tokens.length) {
          const t = tokens[q];
          if (t.type === 'punct' && t.value === '${' && Number.isInteger(t.interpEnd)) {
            q = Math.max(q + 1, t.interpEnd);
            continue;
          }
          if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) {
            const close = matches.get(q);
            if (close === undefined) break;
            q = close + 1;
            continue;
          }
          if (t.type === 'punct' && (t.value === ';' || t.value === ')' || t.value === '}')) break;
          if (t.type === 'punct' && t.value === ',') break;
          if (q > pEnd && t.line > tokens[q - 1].line
              && !lineContinuesExpression(tokens, q - 1, t)) break;
          q += 1;
        }
        if (pEnd > declStart && !isNodeTestBinding && !laterKnownTestAlias) {
          const hasInitializer = tokens[pEnd]?.type === 'punct' && tokens[pEnd].value === '=';
          if (kind === 'var') {
            const names = [];
            collectPatternNames(tokens, matches, declStart, pEnd, names);
            const isParamName = (name) => bindings.some((binding) => binding.name === name
              && binding.kind === 'param' && binding.end === scopeEnd && binding.start <= scopeStart);
            const scopedNames = [];
            for (const name of names) {
              if (!isParamName(name)) scopedNames.push(name);
              else if (hasInitializer) addNames([name], q, scopeEnd, kind);
            }
            addNames(scopedNames, scopeStart, scopeEnd, kind);
          } else {
            addPattern(declStart, pEnd, scopeStart, scopeEnd, kind);
          }
        }
        if (tokens[q]?.type === 'punct' && tokens[q].value === ',') {
          k = q + 1;
          continue;
        }
        break;
      }
    }
  }
  return bindings;
}

function firstSubsequentParamDefaultStart(tokens, matches, start, end) {
  let segStart = start;
  let segIndex = 0;
  let pos = start;
  while (pos <= end) {
    const atEnd = pos === end;
    const token = tokens[pos];
    const atComma = !atEnd && token?.type === 'punct' && token.value === ',';
    if (atEnd || atComma) {
      if (segIndex >= 1) {
        for (let k = segStart; k < pos; k += 1) {
          if (tokens[k]?.type === 'punct' && tokens[k].value === '=') return k + 1;
        }
      }
      if (atEnd) break;
      segIndex += 1;
      segStart = pos + 1;
      pos += 1;
      continue;
    }
    if (token?.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(pos);
      if (close !== undefined && close < end) {
        pos = close + 1;
        continue;
      }
    }
    pos += 1;
  }
  return -1;
}

function extractCallbackInfo(tokens, matches, start, end) {
  while (start < end && tokens[start]?.type === 'punct' && tokens[start].value === '('
      && matches.get(start) === end - 1 && isGroupingParen(tokens, start)) {
    start += 1;
    end -= 1;
  }
  if (start >= end) return null;
  let i = start;
  if (tokens[i]?.type === 'ident' && tokens[i].value === 'async') {
    const next = tokens[i + 1];
    if (next?.type === 'ident' && next.value === 'function') {
      i += 1;
    } else if (next?.type === 'punct' && next.value === '(') {
      const close = matches.get(i + 1);
      if (close !== undefined && tokens[close + 1]?.type === 'punct' && tokens[close + 1].value === '=>') i += 1;
    } else if (next?.type === 'ident' && tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '=>') {
      i += 1;
    }
  }
  if (tokens[i]?.type === 'ident' && tokens[i].value === 'function' && !isPropertyAccessAt(tokens, i)) {
    let j = i + 1;
    if (tokens[j]?.type === 'punct' && tokens[j].value === '*') j += 1;
    if (tokens[j]?.type === 'ident') j += 1;
    if (!(tokens[j]?.type === 'punct' && tokens[j].value === '(')) return null;
    const pClose = matches.get(j);
    if (pClose === undefined || pClose >= end) return null;
    const firstParam = firstParamName(tokens, matches, j + 1, pClose);
    const bodyOpen = pClose + 1;
    if (!(tokens[bodyOpen]?.type === 'punct' && tokens[bodyOpen].value === '{')) return null;
    const bodyClose = matches.get(bodyOpen);
    if (bodyClose === undefined || bodyClose >= end) return null;
    const defaultStart = firstSubsequentParamDefaultStart(tokens, matches, j + 1, pClose);
    const contextStart = defaultStart >= 0 ? defaultStart : bodyOpen + 1;
    return {
      firstParam,
      bodyStart: bodyOpen + 1,
      bodyEnd: bodyClose,
      contextStart,
      ownerStart: bodyOpen,
      ownerEnd: bodyClose,
    };
  }
  let arrow = -1;
  for (let k = i; k < end;) {
    const token = tokens[k];
    if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(k);
      if (close !== undefined && close < end) {
        k = close + 1;
        continue;
      }
    }
    if (token.type === 'punct' && token.value === '=>') {
      arrow = k;
      break;
    }
    k += 1;
  }
  if (arrow < 0) return null;
  const paramsEnd = arrow - 1;
  let firstParam = null;
  if (paramsEnd >= i) {
    const pt = tokens[paramsEnd];
    if (pt?.type === 'ident') firstParam = pt.value;
    else if (pt?.type === 'punct' && pt.value === ')' && Number.isInteger(pt.openIndex)) {
      firstParam = firstParamName(tokens, matches, pt.openIndex + 1, paramsEnd);
    }
  }
  const bodyStart = arrow + 1;
  if (bodyStart >= end) return null;
  let contextStart = bodyStart;
  const paramsCloseToken = tokens[paramsEnd];
  if (paramsCloseToken?.type === 'punct' && paramsCloseToken.value === ')'
      && Number.isInteger(paramsCloseToken.openIndex)) {
    const defaultStart = firstSubsequentParamDefaultStart(tokens, matches, paramsCloseToken.openIndex + 1, paramsEnd);
    if (defaultStart >= 0) contextStart = defaultStart;
  }
  if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart].value === '{') {
    const close = matches.get(bodyStart);
    if (close === undefined || close >= end) return null;
    return {
      firstParam,
      bodyStart: bodyStart + 1,
      bodyEnd: close,
      contextStart,
      ownerStart: bodyStart,
      ownerEnd: close,
    };
  }
  return { firstParam, bodyStart, bodyEnd: end, contextStart, ownerStart: bodyStart, ownerEnd: end };
}

function forEachCallArgument(tokens, matches, open, callback) {
  const close = matches.get(open);
  if (close === undefined) return;
  let argStart = open + 1;
  let pos = open + 1;
  while (pos <= close) {
    const atEnd = pos === close;
    const atComma = tokens[pos]?.type === 'punct' && tokens[pos].value === ',';
    if (atEnd || atComma) {
      callback(argStart, pos);
      if (atEnd) break;
      argStart = pos + 1;
      pos += 1;
      continue;
    }
    const token = tokens[pos];
    if (token?.type === 'punct' && token.value === '${' && Number.isInteger(token.interpEnd)) {
      pos = Math.max(pos + 1, token.interpEnd);
      continue;
    }
    if (token?.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const nestedClose = matches.get(pos);
      if (nestedClose !== undefined && nestedClose < close) {
        pos = nestedClose + 1;
        continue;
      }
    }
    pos += 1;
  }
}

function collectCallContextScopes(tokens, matches, open, scopes) {
  forEachCallArgument(tokens, matches, open, (start, end) => {
    const info = extractCallbackInfo(tokens, matches, start, end);
    if (info?.firstParam) {
      scopes.push({
        name: info.firstParam,
        start: info.contextStart ?? info.bodyStart,
        end: info.bodyEnd,
        ownerStart: info.ownerStart,
        ownerEnd: info.ownerEnd,
      });
    }
  });
}

function unwrapGroupedIdentEnd(tokens, matches, endIndex) {
  let end = endIndex;
  for (let guard = 0; guard < 100; guard += 1) {
    if (!(tokens[end]?.type === 'punct' && tokens[end].value === ')')) break;
    const open = matches.get(end);
    if (open === undefined || open > end) return -1;
    if (!isGroupingParen(tokens, open)) return -1;
    if (open + 1 === end - 1 && tokens[open + 1]?.type === 'ident') return open + 1;
    if (tokens[open + 1]?.type === 'punct' && tokens[open + 1].value === '('
        && matches.get(open + 1) === end - 1) {
      end -= 1;
      continue;
    }
    return -1;
  }
  return tokens[end]?.type === 'ident' ? end : -1;
}

function isDirectCalleeShadowed(tokens, index, helpers) {
  const token = tokens[index];
  if (!(token?.type === 'ident')) return false;
  const bindings = helpers.shadowBindings ?? [];
  return bindings.some((binding) => binding.name === token.value
    && index >= binding.start && index < binding.end);
}

function isKnownReceiverIndex(tokens, matches, index, helpers) {
  const token = tokens[index];
  if (!(token?.type === 'ident') || isPropertyAccessAt(tokens, index)) return false;
  if (tokens[index - 1]?.type === 'punct' && tokens[index - 1].value === '#') return false;
  const bindings = helpers.shadowBindings ?? [];
  if (TEST_CALLEES.has(token.value)) {
    return !bindings.some((binding) => binding.name === token.value
      && index >= binding.start && index < binding.end);
  }
  if (scopedNamespace(token.value, index, helpers)
      || scopedAliasValue(token.value, index, helpers) !== null) {
    if (!bindings.some((binding) => binding.name === token.value
      && index >= binding.start && index < binding.end)) return true;
  }
  return helpers.contextScopes.some((scope) => {
    if (scope.name !== token.value || index < scope.start || index >= scope.end) return false;
    return !bindings.some((binding) => binding.name === scope.name
      && index >= binding.start && index < binding.end
      && binding.start >= scope.ownerStart
      && !(binding.kind === 'param'
        && binding.start === scope.ownerStart && binding.end === scope.ownerEnd));
  });
}

function knownReceiverBeforeProperty(tokens, matches, propertyIndex, helpers) {
  let receiverEnd = propertyIndex - 2;
  if (tokens[receiverEnd]?.type === 'punct' && tokens[receiverEnd].value === '?') receiverEnd -= 1;
  const receiverIndex = unwrapGroupedIdentEnd(tokens, matches, receiverEnd);
  return receiverIndex >= 0 && isKnownReceiverIndex(tokens, matches, receiverIndex, helpers);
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
  for (let j = start; j < end;) {
    const token = tokens[j];
    if (token.type === 'punct' && (token.value === '(' || token.value === '[' || token.value === '{')) {
      const close = matches.get(j);
      if (close !== undefined && close < end) {
        if (memberIndex > j && memberIndex < close) {
          if (!(token.value === '(' && isGroupingParen(tokens, j))) return false;
          if (!rangeMayYieldMember(tokens, matches, j + 1, close, memberIndex)) return false;
        }
        j = close + 1;
        continue;
      }
    }
    j += 1;
  }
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

function parseCallApplyMemberAt(tokens, matches, index) {
  let at = index;
  if (tokens[at]?.type === 'punct' && tokens[at].value === '?') {
    if (!(tokens[at + 1]?.type === 'punct' && tokens[at + 1].value === '.')) return null;
    at += 2;
  } else if (tokens[at]?.type === 'punct' && tokens[at].value === '.') {
    at += 1;
  } else if (!(tokens[at]?.type === 'punct' && tokens[at].value === '[')) {
    return null;
  }
  const prop = tokens[at];
  if (prop?.type === 'ident' && (prop.value === 'call' || prop.value === 'apply')) {
    return { kind: prop.value, end: at };
  }
  if (prop?.type === 'punct' && prop.value === '[') {
    const close = matches.get(at);
    if (close === undefined) return null;
    const lit = staticLiteralTokenWithGrouping(tokens, matches, at + 1, close);
    const name = lit ? staticStringValue(lit) : null;
    if (name === 'call' || name === 'apply') return { kind: name, end: close };
  }
  return null;
}

function memberCallPropertyEnd(tokens, matches, index) {
  return parseCallApplyMemberAt(tokens, matches, index)?.end ?? -1;
}

function callOpenFromCallStart(tokens, index) {
  if (tokens[index]?.type === 'punct' && tokens[index].value === '(') return index;
  if (tokens[index]?.type === 'punct' && tokens[index].value === '?'
      && tokens[index + 1]?.type === 'punct' && tokens[index + 1].value === '.'
      && tokens[index + 2]?.type === 'punct' && tokens[index + 2].value === '(') {
    return index + 2;
  }
  return -1;
}

function calleeInvocationOpenAt(tokens, matches, index) {
  const direct = callOpenFromCallStart(tokens, index);
  if (direct >= 0) return direct;
  const propEnd = memberCallPropertyEnd(tokens, matches, index);
  if (propEnd < 0) return -1;
  const callAt = groupedCalleeEnd(tokens, matches, propEnd) + 1;
  return callOpenFromCallStart(tokens, callAt);
}

function groupedExpressionInvocationOpen(tokens, matches, baseIndex, memberEnd) {
  for (let k = baseIndex - 1; k >= 0; k -= 1) {
    if (!(tokens[k]?.type === 'punct' && tokens[k].value === '(')) continue;
    const close = matches.get(k);
    if (close === undefined || close <= memberEnd) continue;
    if (!isGroupingParen(tokens, k)) continue;
    if (!rangeMayYieldMember(tokens, matches, k + 1, close, memberEnd)) return -1;
    const end = groupedCalleeEnd(tokens, matches, close, baseIndex);
    const callOpen = callOpenFromCallStart(tokens, end + 1);
    if (callOpen >= 0) return callOpen;
  }
  return -1;
}

function isGroupedExpressionInvocation(tokens, matches, baseIndex, memberEnd) {
  return groupedExpressionInvocationOpen(tokens, matches, baseIndex, memberEnd) >= 0;
}

function parseOnlyMemberAt(tokens, matches, index) {
  const token = tokens[index];
  if (token?.type === 'ident' && token.value === 'only') return { token, end: index };
  if (token?.type === 'punct' && token.value === '[') {
    const close = matches.get(index);
    if (close === undefined) return null;
    const lit = staticLiteralTokenWithGrouping(tokens, matches, index + 1, close);
    if (lit && staticStringValue(lit) === 'only') return { token: lit, end: close };
  }
  return null;
}

function isMethodDefinitionName(tokens, matches, index) {
  if (!(tokens[index + 1]?.type === 'punct' && tokens[index + 1].value === '(')) return false;
  const close = matches.get(index + 1);
  if (close === undefined || !(tokens[close + 1]?.type === 'punct' && tokens[close + 1].value === '{')) return false;
  let depth = 0;
  for (let k = index - 1; k >= 0; k -= 1) {
    const token = tokens[k];
    if (token.type !== 'punct') continue;
    if (token.value === '}') depth += 1;
    else if (token.value === '{') {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      return ['object', 'class-decl', 'class-expr'].includes(token.braceKind);
    }
  }
  return false;
}

function scanCallApplyInvocation(tokens, matches, kind, open, flag, helpers) {
  const ranges = [];
  forEachCallArgument(tokens, matches, open, (start, end) => ranges.push([start, end]));
  let targets = [];
  if (kind === 'call') {
    targets = ranges.slice(1);
  } else if (kind === 'apply' && ranges.length >= 2) {
    let start = ranges[1][0];
    let end = ranges[1][1];
    while (start < end && tokens[start]?.type === 'punct' && tokens[start].value === '('
        && matches.get(start) === end - 1) {
      start += 1;
      end -= 1;
    }
    if (start < end && tokens[start]?.type === 'punct' && tokens[start].value === '['
        && matches.get(start) === end - 1) {
      forEachCallArgument(tokens, matches, start, (a, b) => targets.push([a, b]));
    }
  }
  for (const [start, end] of targets) {
    checkOptionsArgument(tokens, matches, start, end, flag);
    const info = extractCallbackInfo(tokens, matches, start, end);
    if (info?.firstParam) {
      helpers.contextScopes.push({
        name: info.firstParam,
        start: info.contextStart ?? info.bodyStart,
        end: info.bodyEnd,
        ownerStart: info.ownerStart,
        ownerEnd: info.ownerEnd,
      });
    }
  }
}

function inspectTestCallee(tokens, matches, helpers, baseIndex, afterIndex, optionsAllowed, flag) {
  const immediate = groupedCalleeEnd(tokens, matches, afterIndex, baseIndex) + 1;
  const next = tokens[immediate];
  const directCallOpen = callOpenFromCallStart(tokens, immediate);
  if (directCallOpen >= 0) {
    if (optionsAllowed) {
      const directName = tokens[baseIndex]?.type === 'ident' ? tokens[baseIndex].value : null;
      const directAlias = directName ? scopedAliasValue(directName, baseIndex, helpers) : null;
      const isOnlyDirect = directAlias !== null
        ? directAlias === 'only'
        : directName === 'only';
      if (isOnlyDirect && !isMethodDefinitionName(tokens, matches, baseIndex)) {
        flag(tokens[baseIndex]);
      }
      scanTestCallArguments(tokens, matches, directCallOpen, flag);
      collectCallContextScopes(tokens, matches, directCallOpen, helpers.contextScopes);
    }
    return;
  }
  const callApply = parseCallApplyMemberAt(tokens, matches, immediate);
  if (callApply) {
    const callAt = groupedCalleeEnd(tokens, matches, callApply.end, baseIndex) + 1;
    const invocationOpen = callOpenFromCallStart(tokens, callAt);
    if (invocationOpen >= 0) {
      if (optionsAllowed) {
        const directName = tokens[baseIndex]?.type === 'ident' ? tokens[baseIndex].value : null;
        const directAlias = directName ? scopedAliasValue(directName, baseIndex, helpers) : null;
        const isOnlyDirect = directAlias !== null
          ? directAlias === 'only'
          : directName === 'only';
        if (isOnlyDirect && !isMethodDefinitionName(tokens, matches, baseIndex)) {
          flag(tokens[baseIndex]);
        }
        scanCallApplyInvocation(tokens, matches, callApply.kind, invocationOpen, flag, helpers);
      }
      return;
    }
  }
  let memberStart = null;
  if (next?.type === 'punct' && next.value === '.') {
    memberStart = immediate + 1;
  } else if (next?.type === 'punct' && next.value === '?'
      && tokens[immediate + 1]?.type === 'punct' && tokens[immediate + 1].value === '.') {
    memberStart = immediate + 2;
  } else if (next?.type === 'punct' && next.value === '[') {
    memberStart = immediate;
  }
  if (memberStart === null) return;
  const member = parseOnlyMemberAt(tokens, matches, memberStart);
  if (!member) return;
  const callAt = groupedCalleeEnd(tokens, matches, member.end, baseIndex) + 1;
  let invoked = false;
  let invocationOpen = callOpenFromCallStart(tokens, callAt);
  if (invocationOpen >= 0) invoked = true;
  else {
    const callOpen = calleeInvocationOpenAt(tokens, matches, callAt);
    if (callOpen >= 0) {
      invoked = true;
      invocationOpen = callOpen;
    }
  }
  if (!invoked) {
    invocationOpen = groupedExpressionInvocationOpen(tokens, matches, baseIndex, member.end);
    if (invocationOpen >= 0) invoked = true;
  }
  if (!invoked) return;
  flag(member.token);
  if (optionsAllowed && invocationOpen >= 0) {
    collectCallContextScopes(tokens, matches, invocationOpen, helpers.contextScopes);
  }
}

function collectFocusedTestFindings(tokens, matches, rel, findings) {
  const flaggedTokens = new WeakSet();
  const flag = (token) => {
    if (token && flaggedTokens.has(token)) return;
    if (token) flaggedTokens.add(token);
    findings.push({
      code: 'LINT_FOCUSED_TEST',
      path: rel,
      line: token?.line ?? 0,
      message: 'focused test (.only / only: true) found',
    });
  };
  const helpers = collectTestImports(tokens, matches);
  helpers.shadowBindings = collectShadowBindings(tokens, matches, helpers);
  for (const name of helpers.nonTestBindings) {
    helpers.shadowBindings.push({ name, start: 0, end: tokens.length, kind: 'import' });
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'punct' && token.value === ']') {
      const bracketCall = nodeTestBracketCallInfo(tokens, matches, i);
      if (bracketCall) {
        if (bracketCall.name === 'only') {
          inspectTestCallee(tokens, matches, helpers, bracketCall.baseEnd, bracketCall.baseEnd, true, flag);
        } else if (TEST_CALLEES.has(bracketCall.name)) {
          inspectTestCallee(tokens, matches, helpers, i, i, true, flag);
        }
      }
      continue;
    }
    if (token.type !== 'ident') continue;
    const isCanonical = TEST_CALLEES.has(token.value);
    const isAlias = scopedAliasValue(token.value, i, helpers) !== null;
    if (isCanonical || isAlias) {
      const prev = tokens[i - 1];
      if (prev?.type === 'punct' && prev.value === '#') continue;
      if (prev?.type === 'ident' && (prev.value === 'function' || prev.value === 'class')) continue;
      const propertyAccess = isPropertyAccessAt(tokens, i);
      if (isAlias && propertyAccess && !isCanonical) continue;
      const optionsAllowed = !propertyAccess
        || knownReceiverBeforeProperty(tokens, matches, i, helpers)
        || nodeTestDirectReceiverBeforeProperty(tokens, matches, i);
      if (propertyAccess && !optionsAllowed) continue;
      if (!propertyAccess && isDirectCalleeShadowed(tokens, i, helpers)) continue;
      inspectTestCallee(tokens, matches, helpers, i, i, optionsAllowed, flag);
    }
    if (isKnownReceiverIndex(tokens, matches, i, helpers)) {
      const baseEnd = groupedCalleeEnd(tokens, matches, i);
      let bracketStart = -1;
      const next = tokens[baseEnd + 1];
      if (next?.type === 'punct' && next.value === '[') bracketStart = baseEnd + 1;
      else if (next?.type === 'punct' && next.value === '?'
          && tokens[baseEnd + 2]?.type === 'punct' && tokens[baseEnd + 2].value === '.'
          && tokens[baseEnd + 3]?.type === 'punct' && tokens[baseEnd + 3].value === '[') {
        bracketStart = baseEnd + 3;
      }
      if (bracketStart >= 0) {
        const close = matches.get(bracketStart);
        if (close !== undefined) {
          const lit = staticLiteralTokenWithGrouping(tokens, matches, bracketStart + 1, close);
          const name = lit ? staticStringValue(lit) : null;
          if (name === 'only') {
            inspectTestCallee(tokens, matches, helpers, i, baseEnd, true, flag);
          } else if (TEST_CALLEES.has(name)) {
            inspectTestCallee(tokens, matches, helpers, i, close, true, flag);
          }
        }
      }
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
