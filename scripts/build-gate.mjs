#!/usr/bin/env node
/**
 * Build gate for agent-lark-ui (Step 0 bootstrap).
 *
 * The package ships ESM source directly through `exports` and `bin` with no
 * compilation step, so the build gate verifies the publishable assembly:
 * package metadata parses, every `exports`/`bin`/`files` target exists inside
 * the repository, every bin target carries the Node shebang, and the relative
 * ESM import graph reachable from all entry points resolves to exact existing
 * files inside the repository. Findings fail closed with exit 1.
 *
 * Zero-dependency; imports only Node builtins.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const RULES = Object.freeze([
  'BUILD_PACKAGE_INVALID',
  'BUILD_BIN_INVALID',
  'BUILD_EXPORTS_INVALID',
  'BUILD_MAIN_INVALID',
  'BUILD_BROWSER_INVALID',
  'BUILD_FILES_INVALID',
  'BUILD_NO_ENTRYPOINTS',
  'BUILD_IMPORT_UNRESOLVED',
  'BUILD_IMPORT_OUTSIDE_ROOT',
  'BUILD_IMPORT_NOT_PACKED',
  'BUILD_ENTRY_NOT_PACKED',
  'BUILD_FS_READ_FAILED',
]);

const NODE_SHEBANG = '#!/usr/bin/env -S node --';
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

function normalizeRel(value) {
  return String(value).replace(/^\.\//, '').split(path.sep).join('/');
}

function hasGlobMagic(pattern) {
  return /[*?[\]{}]/.test(pattern) || pattern.includes('\\') || /[@+?!*]\(/.test(pattern);
}

const BRACE_ESCAPE_TOKENS = Object.freeze({
  '\\': '\u0000BS\u0000',
  '{': '\u0000BO\u0000',
  '}': '\u0000BC\u0000',
  ',': '\u0000BM\u0000',
  '.': '\u0000BP\u0000',
});
const BRACE_UNESCAPE = Object.freeze([
  ['\u0000BS\u0000', '\\'],
  ['\u0000BO\u0000', '{'],
  ['\u0000BC\u0000', '}'],
  ['\u0000BM\u0000', ','],
  ['\u0000BP\u0000', '.'],
]);

function escapeBraceSyntax(value) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      const token = BRACE_ESCAPE_TOKENS[value[i + 1]];
      if (token) {
        out += token;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function unescapeBraceSyntax(value) {
  let out = value;
  for (const [token, ch] of BRACE_UNESCAPE) out = out.split(token).join(ch);
  return out;
}

function expandBraceRange(body) {
  const numeric = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  if (numeric) {
    const start = Number(numeric[1]);
    const end = Number(numeric[2]);
    const rawStep = numeric[3] === undefined ? 1 : Math.abs(Number(numeric[3]));
    const step = rawStep === 0 ? 1 : rawStep;
    const direction = start <= end ? 1 : -1;
    const width = Math.max(numeric[1].length, numeric[2].length);
    const padded = [numeric[1], numeric[2], numeric[3]]
      .some((part) => part !== undefined && /^-?0\d/.test(part));
    const values = [];
    for (let value = start; direction > 0 ? value <= end : value >= end; value += direction * step) {
      let text = String(value);
      if (padded) {
        const need = width - text.length;
        if (need > 0) {
          const zeros = '0'.repeat(need);
          text = value < 0 ? `-${zeros}${text.slice(1)}` : `${zeros}${text}`;
        }
      }
      values.push(text);
    }
    return values;
  }
  const chars = /^([\s\S])\.\.([\s\S])(?:\.\.(-?\d+))?$/.exec(body);
  if (chars) {
    const start = chars[1].codePointAt(0);
    const end = chars[2].codePointAt(0);
    const rawStep = chars[3] === undefined ? 1 : Math.abs(Number(chars[3]));
    const step = rawStep === 0 ? 1 : rawStep;
    const direction = start <= end ? 1 : -1;
    const values = [];
    for (let code = start; direction > 0 ? code <= end : code >= end; code += direction * step) {
      values.push(String.fromCodePoint(code));
    }
    return values;
  }
  return null;
}

function findBraceOpen(pattern) {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== '{') continue;
    if (i > 0 && pattern[i - 1] === '$') {
      let depth = 1;
      let j = i + 1;
      while (j < pattern.length && depth > 0) {
        if (pattern[j] === '{') depth += 1;
        else if (pattern[j] === '}') depth -= 1;
        j += 1;
      }
      if (depth > 0) return -1;
      i = j - 1;
      continue;
    }
    return i;
  }
  return -1;
}

function balancedBraceMatch(str) {
  let ai = str.indexOf('{');
  let bi = str.indexOf('}', ai + 1);
  if (!(ai >= 0 && bi > 0)) return null;
  const begs = [];
  let left = str.length;
  let right;
  let result;
  let i = ai;
  while (i >= 0 && !result) {
    if (i === ai) {
      begs.push(i);
      ai = str.indexOf('{', i + 1);
    } else if (begs.length === 1) {
      const r = begs.pop();
      if (r !== undefined) result = [r, bi];
    } else {
      const beg = begs.pop();
      if (beg !== undefined && beg < left) {
        left = beg;
        right = bi;
      }
      bi = str.indexOf('}', i + 1);
    }
    i = ai < bi && ai >= 0 ? ai : bi;
  }
  if (begs.length && right !== undefined) result = [left, right];
  if (!result) return null;
  const [start, end] = result;
  return {
    pre: str.slice(0, start),
    body: str.slice(start + 1, end),
    post: str.slice(end + 1),
  };
}

function parseCommaPartsEscaped(str) {
  if (!str) return [''];
  const match = balancedBraceMatch(str);
  if (!match) return str.split(',');
  const { pre, body, post } = match;
  const parts = pre.split(',');
  parts[parts.length - 1] += `{${body}}`;
  const postParts = parseCommaPartsEscaped(post);
  if (post.length) {
    parts[parts.length - 1] += postParts.shift();
    parts.push(...postParts);
  }
  return parts;
}

function expandBracesTransformed(pattern) {
  if (!pattern) return [];
  const max = 100000;
  const escapedClose = BRACE_ESCAPE_TOKENS['}'];
  const expandInner = (str, isTop) => {
    const expansions = [];
    const match = balancedBraceMatch(str);
    if (!match) return [str];
    const pre = match.pre;
    const body = match.body;
    const post = match.post.length ? expandInner(match.post, false) : [''];
    if (/\$$/.test(pre)) {
      for (let k = 0; k < post.length && k < max; k += 1) {
        expansions.push(`${pre}{${body}}${post[k]}`);
      }
      return expansions;
    }
    const isNumeric = /^-?\d+\.\.-?\d+(?:\.\.-?\d+)?$/.test(body);
    const isAlpha = /^[a-zA-Z]\.\.[a-zA-Z](?:\.\.-?\d+)?$/.test(body);
    const isSequence = isNumeric || isAlpha;
    const isOptions = body.indexOf(',') >= 0;
    if (!isSequence && !isOptions) {
      if (/,(?!,).*\}/.test(match.post)) {
        return expandInner(`${pre}{${body}${escapedClose}${match.post}`, true);
      }
      return [str];
    }
    let parts;
    if (isSequence) {
      parts = body.split(/\.\./);
    } else {
      parts = parseCommaPartsEscaped(body);
      if (parts.length === 1 && parts[0] !== undefined) {
        parts = expandInner(parts[0], false).map((part) => `{${part}}`);
        if (parts.length === 1) return post.map((suffix) => `${pre}${parts[0]}${suffix}`);
      }
    }
    let values;
    if (isSequence && parts[0] !== undefined && parts[1] !== undefined) {
      values = expandBraceRange(body) ?? [];
    } else {
      values = [];
      for (const part of parts) {
        for (const expanded of expandInner(part, false)) values.push(expanded);
      }
    }
    for (const value of values) {
      for (const suffix of post) {
        if (expansions.length >= max) break;
        const expansion = `${pre}${value}${suffix}`;
        if (!isTop || isSequence || expansion) expansions.push(expansion);
      }
    }
    return expansions;
  };
  return expandInner(pattern, true);
}

function expandBraces(pattern) {
  let source = pattern;
  if (source.slice(0, 2) === '{}') source = `\\{\\}${source.slice(2)}`;
  return expandBracesTransformed(escapeBraceSyntax(source)).map(unescapeBraceSyntax);
}

const POSIX_CLASSES = Object.freeze([
  ['[:alnum:]', '\\p{L}\\p{Nl}\\p{Nd}', true, false],
  ['[:alpha:]', '\\p{L}\\p{Nl}', true, false],
  ['[:ascii:]', '\\x00-\\x7f', false, false],
  ['[:blank:]', '\\p{Zs}\\t', true, false],
  ['[:cntrl:]', '\\p{Cc}', true, false],
  ['[:digit:]', '\\p{Nd}', true, false],
  ['[:graph:]', '\\p{Z}\\p{C}', true, true],
  ['[:lower:]', '\\p{Ll}', true, false],
  ['[:print:]', '\\p{C}', true, false],
  ['[:punct:]', '\\p{P}', true, false],
  ['[:space:]', '\\p{Z}\\t\\r\\n\\v\\f', true, false],
  ['[:upper:]', '\\p{Lu}', true, false],
  ['[:word:]', '\\p{L}\\p{Nl}\\p{Nd}\\p{Pc}', true, false],
  ['[:xdigit:]', 'A-Fa-f0-9', false, false],
]);

function escapeRegexLiteralChar(ch) {
  return '\\^$.|+()[]{}*?-'.includes(ch) ? `\\${ch}` : ch;
}

function escapeClassRangeChar(ch) {
  return '[\\]-'.includes(ch) ? `\\${ch}` : ch;
}

function escapeRegexClassLiteral(ch) {
  return /[-[\]{}()*+?.,\\^$|#\s]/.test(ch) ? `\\${ch}` : ch;
}

function compileCharClass(pattern, start) {
  const ranges = [];
  const negs = [];
  let i = start + 1;
  let sawStart = false;
  let escaping = false;
  let negate = false;
  let endPos = start;
  let rangeStart = '';
  let uflag = false;
  const src = pattern;
  WHILE: while (i < src.length) {
    const c = src[i];
    if (c === '/') return null;
    if ((c === '!' || c === '^') && i === start + 1) {
      negate = true;
      i += 1;
      continue;
    }
    if (c === ']' && sawStart && !escaping) {
      endPos = i + 1;
      break;
    }
    sawStart = true;
    if (c === '\\') {
      if (!escaping) {
        escaping = true;
        i += 1;
        continue;
      }
    }
    if (c === '[' && !escaping) {
      for (const [cls, source, needsU, isNegated] of POSIX_CLASSES) {
        if (!src.startsWith(cls, i)) continue;
        if (rangeStart) return { source: '(?!)', next: pattern.length - 1 };
        i += cls.length;
        if (isNegated) negs.push(source);
        else ranges.push(source);
        if (needsU) uflag = true;
        continue WHILE;
      }
    }
    escaping = false;
    if (rangeStart) {
      if (c > rangeStart) {
        ranges.push(`${escapeClassRangeChar(rangeStart)}-${escapeClassRangeChar(c)}`);
      } else if (c === rangeStart) {
        ranges.push(escapeClassRangeChar(c));
      }
      rangeStart = '';
      i += 1;
      continue;
    }
    if (src.startsWith('-]', i + 1)) {
      ranges.push(escapeClassRangeChar(`${c}-`));
      i += 2;
      continue;
    }
    if (src.startsWith('-', i + 1)) {
      rangeStart = c;
      i += 2;
      continue;
    }
    ranges.push(escapeClassRangeChar(c));
    i += 1;
  }
  if (endPos < i) return null;
  if (!ranges.length && !negs.length) return { source: '(?!)', next: pattern.length - 1 };
  if (negs.length === 0 && ranges.length === 1 && /^\\?.$/.test(ranges[0]) && !negate) {
    const raw = ranges[0].length === 2 ? ranges[0].slice(-1) : ranges[0];
    return { source: `(?!/)${escapeRegexClassLiteral(raw)}`, next: endPos - 1, uflag };
  }
  const sranges = `[${negate ? '^' : ''}${ranges.join('')}]`;
  const snegs = `[${negate ? '' : '^'}${negs.join('')}]`;
  const combined = ranges.length && negs.length
    ? `(${sranges}|${snegs})`
    : ranges.length ? sranges : snegs;
  return { source: `(?!/)(?:${combined})`, next: endPos - 1, uflag };
}

function findExtglobClose(pattern, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      const cls = compileCharClass(pattern, i);
      if (cls) {
        i = cls.next;
        continue;
      }
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitExtglobAlternatives(body) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') {
      if (body[i + 1] === '|') {
        if (depth === 0) {
          parts.push(body.slice(start, i));
          start = i + 2;
        }
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '[') {
      const cls = compileCharClass(body, i);
      if (cls) {
        i = cls.next;
        continue;
      }
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth > 0) depth -= 1;
    } else if (ch === '|' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function findSegmentEnd(pattern, start) {
  let depth = 0;
  for (let i = start; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      const cls = compileCharClass(pattern, i);
      if (cls) {
        i = cls.next;
        continue;
      }
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth > 0) depth -= 1;
    } else if (ch === '/' && depth === 0) {
      return i;
    }
  }
  return pattern.length;
}

function compileGlobFragment(pattern, options = {}) {
  const { inSegment = false, trailingSuffix = '' } = options;
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if ((ch === '@' || ch === '?' || ch === '+' || ch === '*' || ch === '!')
        && pattern[i + 1] === '(') {
      const close = findExtglobClose(pattern, i + 1);
      if (close > i + 2) {
        const body = pattern.slice(i + 2, close);
        if (!body.includes('/')) {
          const alternatives = splitExtglobAlternatives(body);
          if (alternatives.length > 0) {
            const segmentEnd = findSegmentEnd(pattern, close + 1);
            const suffixRaw = pattern.slice(close + 1, segmentEnd);
            const suffixSource = compileGlobFragment(suffixRaw, { inSegment: true });
            const altSource = alternatives
              .map((alternative) => compileGlobFragment(alternative, {
                inSegment: true,
                trailingSuffix: suffixSource + trailingSuffix,
              }))
              .join('|');
            if (ch === '@') out += `(?:${altSource})`;
            else if (ch === '?') out += `(?:${altSource})?`;
            else if (ch === '+') out += `(?:${altSource})+`;
            else if (ch === '*') out += `(?:${altSource})*`;
            else if (alternatives[alternatives.length - 1] === '') {
              out += '[^/]+';
              i = close;
              continue;
            } else {
              let prefixOnlyNeg = true;
              for (let p = 0; p < i;) {
                if (pattern[p] !== '!' || pattern[p + 1] !== '(') {
                  prefixOnlyNeg = false;
                  break;
                }
                const prefixClose = findExtglobClose(pattern, p + 1);
                if (prefixClose < 0) {
                  prefixOnlyNeg = false;
                  break;
                }
                p = prefixClose + 1;
              }
              const atSegmentStart = i === 0 || (inSegment && prefixOnlyNeg);
              const suffixPart = atSegmentStart && /^\*+$/.test(suffixRaw) ? '[^/]+' : suffixSource;
              const lookaSuffix = suffixPart + trailingSuffix;
              out += `(?!(?:${altSource})${lookaSuffix}(?:/|$))(?:[^/]*)${suffixSource}`;
              i = segmentEnd - 1;
              continue;
            }
            i = close;
            continue;
          }
        }
      }
    }
    if (ch === '*') {
      const segmentStart = !inSegment && (i === 0 || pattern[i - 1] === '/');
      if (pattern[i + 1] === '*'
          && segmentStart
          && (i + 2 === pattern.length || pattern[i + 2] === '/')) {
        i += 1;
        if (pattern[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const cls = compileCharClass(pattern, i);
      if (cls) {
        out += cls.source;
        i = cls.next;
      } else {
        out += '\\[';
      }
    } else if (ch === '\\') {
      if (i + 1 < pattern.length) {
        out += escapeRegexLiteralChar(pattern[i + 1]);
        i += 1;
      } else {
        out += '\\\\';
      }
    } else {
      out += escapeRegexLiteralChar(ch);
    }
  }
  return out;
}
function compileGlobPattern(pattern) {
  const segments = pattern.split('/');
  let out = '';
  let skipSeparator = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === '**') {
      if (index > 0 && !skipSeparator) out += '/';
      if (index === segments.length - 1) out += '.*';
      else {
        out += '(?:.*/)?';
        skipSeparator = true;
      }
      continue;
    }
    if (index > 0 && !skipSeparator) out += '/';
    out += compileGlobFragment(segment, { inSegment: true });
    skipSeparator = false;
  }
  return out;
}

function globPatternToRegExp(pattern) {
  try {
    const source = compileGlobPattern(pattern);
    return new RegExp(`^${source}$`, /\\[pP]\{/.test(source) ? 'iu' : 'i');
  } catch {
    return /(?!)/;
  }
}

const SEGMENT_REGEXP_CACHE = new Map();
function globSegmentToRegExp(segment) {
  let compiled = SEGMENT_REGEXP_CACHE.get(segment);
  if (!compiled) {
    try {
      const source = compileGlobFragment(segment, { inSegment: true });
      compiled = new RegExp(`^${source}$`, /\\[pP]\{/.test(source) ? 'iu' : 'i');
    } catch {
      compiled = /(?!)/;
    }
    SEGMENT_REGEXP_CACHE.set(segment, compiled);
  }
  return compiled;
}

function globPartialDirectoryMatch(expanded, rel) {
  if (!expanded.includes('/')) {
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    return globPatternToRegExp(expanded).test(base);
  }
  const patSegs = expanded.split('/');
  const relSegs = rel.split('/');
  const memo = new Map();
  const visit = (pi, si) => {
    if (si === relSegs.length) return true;
    if (pi === patSegs.length) return false;
    const key = `${pi}:${si}`;
    if (memo.has(key)) return memo.get(key);
    let result;
    if (patSegs[pi] === '**') {
      result = visit(pi + 1, si) || visit(pi, si + 1);
    } else {
      result = globSegmentToRegExp(patSegs[pi]).test(relSegs[si]) && visit(pi + 1, si + 1);
    }
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

function entryPartialDirectoryMatch(entry, dirRel) {
  const lowerDir = dirRel.toLowerCase();
  if (entry.directory) {
    const lowerTarget = entry.target.replace(/\/+$/, '').toLowerCase();
    if (lowerDir === lowerTarget || lowerDir.startsWith(`${lowerTarget}/`)) return true;
  }
  const base = dirRel.slice(dirRel.lastIndexOf('/') + 1);
  for (const expanded of expandBraces(entry.target)) {
    if (entry.negated) {
      const regex = globPatternToRegExp(expanded);
      if (!expanded.includes('/')) {
        if (regex.test(base)) return true;
      } else if (regex.test(dirRel) || regex.test(`${dirRel}/`)) {
        return true;
      }
      continue;
    }
    if (!expanded.includes('/')) {
      if (globPatternToRegExp(expanded).test(base)) return true;
    } else if (globPartialDirectoryMatch(expanded, dirRel)) {
      return true;
    }
  }
  return false;
}

function normalizeRequiredFile(value) {
  return normalizeRel(String(value)).replace(/^\/+/, '');
}

function collectRequiredFileTargets(pkg) {
  const targets = [];
  if (typeof pkg.main === 'string' && pkg.main) targets.push(pkg.main);
  if (typeof pkg.browser === 'string' && pkg.browser) targets.push(pkg.browser);
  for (const target of collectBinTargets(pkg.bin)) targets.push(target);
  return targets.map(normalizeRequiredFile).filter(Boolean);
}

function directoryIsTraversed(dirRel, entries, pkg) {
  const lowerDir = dirRel.toLowerCase();
  let included = false;
  for (const entry of entries) {
    if (entry.specificFile) continue;
    if (entryPartialDirectoryMatch(entry, dirRel)) included = !entry.negated;
  }
  for (const entry of entries) {
    if (!entry.specificFile || entry.negated) continue;
    const lowerTarget = normalizeRequiredFile(entry.target).toLowerCase();
    if (lowerTarget.startsWith(`${lowerDir}/`)) included = true;
  }
  for (const target of collectRequiredFileTargets(pkg)) {
    if (target.toLowerCase().startsWith(`${lowerDir}/`)) included = true;
  }
  return included;
}

function fileParentsAreTraversed(rel, entries, pkg) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    if (!directoryIsTraversed(parts.slice(0, i).join('/'), entries, pkg)) return false;
  }
  return true;
}

function matchesFileEntry(rel, entry, parentTraversed) {
  const pattern = entry.target;
  if (!pattern) return false;
  const lowerRel = rel.toLowerCase();
  if (entry.directory) {
    const lowerTarget = pattern.replace(/\/+$/, '').toLowerCase();
    if (lowerRel === lowerTarget || lowerRel.startsWith(`${lowerTarget}/`)) return true;
  }
  const lowerBase = lowerRel.slice(lowerRel.lastIndexOf('/') + 1);
  for (const expanded of expandBraces(pattern)) {
    if (!expanded.includes('/')) {
      if (!parentTraversed) continue;
      if (hasGlobMagic(expanded)) {
        if (globPatternToRegExp(expanded).test(lowerBase)) return true;
      } else if (lowerBase === expanded.toLowerCase()) {
        return true;
      }
      continue;
    }
    if (!hasGlobMagic(expanded)) {
      if (lowerRel === expanded.toLowerCase()) return true;
      continue;
    }
    if (globPatternToRegExp(expanded).test(rel)) return true;
  }
  return false;
}
function collectBinTargets(bin) {
  const targets = [];
  if (typeof bin === 'string') targets.push(bin);
  else if (bin && typeof bin === 'object') {
    for (const value of Object.values(bin)) {
      if (typeof value === 'string') targets.push(value);
    }
  }
  return targets;
}

function isAlwaysIncludedPath(rel) {
  return !rel.includes('/') && (rel === 'package.json'
    || /^readme(?:\..*)?$/i.test(rel) || /^licen[cs]e(?:\..*)?$/i.test(rel));
}

function isRootMainBinBrowserPath(rel, pkg) {
  if (typeof pkg.main === 'string' && rel === normalizeRel(pkg.main)) return true;
  if (typeof pkg.browser === 'string' && rel === normalizeRel(pkg.browser)) return true;
  return collectBinTargets(pkg.bin).some((target) => rel === normalizeRel(target));
}

function isStrictMandatoryExcludedPath(rel) {
  const parts = rel.split('/');
  if (parts.some((part) => part === '.git')) return true;
  if (parts[0] === 'node_modules') return true;
  if (parts[parts.length - 1] === '.npmrc') return true;
  return rel === 'package-lock.json' || rel === 'yarn.lock'
    || rel === 'pnpm-lock.yaml' || rel === 'bun.lockb';
}

function isDefaultExcludedDirectoryPath(rel) {
  const parts = rel.split('/');
  const parents = parts.slice(0, -1);
  if (parents.some((part) => part === '.DS_Store' || part.startsWith('._'))) return true;
  if (parts.slice(0, -1).some((part) => part === '.git' || part === '.svn'
      || part === '.hg' || part === 'CVS')) return true;
  return rel === 'archived-packages' || rel.startsWith('archived-packages/');
}

function isDefaultExcludedFilePath(rel) {
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  if (base === '.npmignore' || base === '.gitignore' || base === '.npmrc'
      || base === 'npm-debug.log' || base === '.DS_Store') {
    return true;
  }
  if (base.startsWith('._') || /^\..*\.swp$/.test(base) || base.endsWith('.orig')) return true;
  if (rel === '.lock-wscript' || rel === 'build/config.gypi') return true;
  return parts.length === 1 && parts[0].startsWith('.wafpickle-');
}

function isDefaultExcludedPath(rel) {
  return isDefaultExcludedDirectoryPath(rel) || isDefaultExcludedFilePath(rel);
}

function normalizeFilesEntry(entry) {
  let target = String(entry);
  let bangCount = 0;
  while (target.startsWith('!')) {
    bangCount += 1;
    target = target.slice(1);
  }
  if (target.startsWith('./')) target = target.slice(1);
  target = target.replace(/^\/+/, '');
  if (target.endsWith('/*')) target += '*';
  return { negated: bangCount % 2 === 1, target };
}

function parseIgnoreRules(text) {
  const rules = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let pattern = trimmed;
    let bangCount = 0;
    while (pattern.startsWith('!')) {
      bangCount += 1;
      pattern = pattern.slice(1);
    }
    const negated = bangCount % 2 === 1;
    if (!pattern) continue;
    let dirOnly = false;
    if (pattern.endsWith('/')) {
      dirOnly = true;
      pattern = pattern.replace(/\/+$/, '');
    }
    if (!pattern) continue;
    let anchored = false;
    if (pattern.startsWith('/')) {
      anchored = true;
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;
    for (const expanded of expandBraces(pattern)) {
      rules.push({ negated, pattern: expanded, dirOnly, anchored, regex: globPatternToRegExp(expanded) });
    }
  }
  return rules;
}

function readIgnoreFile(filePath, report) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    if (report) report(filePath, `unable to read ignore file: ${error?.message ?? String(error)}`);
    return null;
  }
  return parseIgnoreRules(text);
}

function ignoreRuleMatches(rel, rule) {
  const target = rel.toLowerCase();
  const pattern = rule.pattern.toLowerCase();
  const match = (value) => {
    if (pattern.includes('/') || rule.anchored) return rule.regex.test(value);
    const base = value.slice(value.lastIndexOf('/') + 1);
    return rule.regex.test(base);
  };
  if (rule.dirOnly) {
    if (!target.endsWith('/')) return false;
    return match(target.slice(0, -1));
  }
  if (rule.negated) return match(target);
  const parts = target.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    if (match(parts.slice(0, i).join('/'))) return true;
  }
  return false;
}

function ignoreRuleMatchesPartial(rel, rule) {
  if (rule.negated) {
    if (ignoreRuleMatches(rel, rule)) return true;
    const target = rel.toLowerCase().replace(/\/+$/, '');
    const expanded = rule.pattern.toLowerCase();
    if (!expanded.includes('/') && !rule.anchored) {
      const base = target.slice(target.lastIndexOf('/') + 1);
      return globPartialDirectoryMatch(expanded, base);
    }
    return globPartialDirectoryMatch(expanded, target);
  }
  return ignoreRuleMatches(rel, rule) || ignoreRuleMatches(`${rel}/`, rule);
}

function ignoreRulesForLevel(level, parts, pkg, root, report) {
  const dir = level === 0 ? '' : parts.slice(0, level).join('/');
  const npmRules = readIgnoreFile(path.resolve(root, dir, '.npmignore'), report);
  const gitRules = readIgnoreFile(path.resolve(root, dir, '.gitignore'), report);
  if (level === 0 && Array.isArray(pkg.files)) return [];
  return npmRules ?? gitRules;
}

function applyRequiredRules(requiredByTopDir, parts, level, relative, included) {
  if (!requiredByTopDir || level !== 1) return included;
  const rules = requiredByTopDir.get(parts[0].toLowerCase());
  if (!rules) return included;
  let next = included;
  for (const rule of rules) {
    if (ignoreRuleMatches(relative, rule)) next = true;
  }
  return next;
}

function directoryPrefixPasses(dirParts, pkg, root, report, requiredByTopDir, filesEntries = null) {
  let included = true;
  for (let level = 0; level < dirParts.length; level += 1) {
    const relative = dirParts.slice(level).join('/');
    if (isDefaultExcludedPath(relative) && !(filesEntries && level === 0)) included = false;
    const rules = ignoreRulesForLevel(level, dirParts, pkg, root, report);
    if (rules) {
      for (const rule of rules) {
        if (rule.negated !== included && ignoreRuleMatchesPartial(relative, rule)) {
          included = rule.negated;
        }
      }
    }
    included = applyRequiredRules(requiredByTopDir, dirParts, level, relative, included);
  }
  return included;
}

function matchesDirectoryEntryPrefix(entry, prefix) {
  if (entry.specificFile) return false;
  let target = entry.target;
  for (;;) {
    if (matchesFileEntry(prefix, { ...entry, target }, true)) return true;
    if (!target.endsWith('/**')) return false;
    target = target.slice(0, -3).replace(/\/+$/, '');
    if (!target) return false;
  }
}

function directoryWalkerIsExact(entries, dirParts) {
  if (!dirParts.length) return true;
  const prefix = dirParts.join('/');
  return entries.some((entry) => matchesDirectoryEntryPrefix(entry, prefix));
}

function hasTraversableDirectoryMatch(entries, parts) {
  for (let prefixLength = 1; prefixLength < parts.length; prefixLength += 1) {
    const prefix = parts.slice(0, prefixLength).join('/');
    if (entries.some((entry) => matchesDirectoryEntryPrefix(entry, prefix))) return true;
  }
  return false;
}

function applyIgnoreLevels(rel, pkg, root, initialIncluded, report, requiredByTopDir, filesEntries = null, rootStrictIncluded = false) {
  const parts = rel.split('/');
  let included = initialIncluded;
  for (let level = 0; level < parts.length; level += 1) {
    const relative = parts.slice(level).join('/');
    if (isDefaultExcludedPath(relative) && !(filesEntries && level === 0)) included = false;
    const rules = ignoreRulesForLevel(level, parts, pkg, root, report);
    if (rules && (!filesEntries || included || level === 0
        || directoryWalkerIsExact(filesEntries, parts.slice(0, level)))) {
      for (const rule of rules) {
        if (rule.negated !== included && ignoreRuleMatches(relative, rule)) {
          included = rule.negated;
        }
      }
    }
    included = applyRequiredRules(requiredByTopDir, parts, level, relative, included);
    if (level === 0 && rootStrictIncluded) included = true;
  }
  return included;
}

function applyIgnoreFiles(rel, pkg, root, initialIncluded, report, requiredByTopDir, filesEntries = null, rootStrictIncluded = false) {
  if (!root) return initialIncluded;
  const parts = rel.split('/');
  for (let prefixLength = 1; prefixLength < parts.length; prefixLength += 1) {
    if (!directoryPrefixPasses(parts.slice(0, prefixLength), pkg, root, report, requiredByTopDir, filesEntries)) return false;
  }
  return applyIgnoreLevels(rel, pkg, root, initialIncluded, report, requiredByTopDir, filesEntries, rootStrictIncluded);
}

function directoryEntryIncludedAsFile(dirRel, entries) {
  let included = false;
  for (const entry of entries) {
    if (entry.specificFile) continue;
    if (matchesFileEntry(dirRel, entry, true)) included = !entry.negated;
  }
  return included;
}

function specificEntryTargetMatches(entry, lowerRel) {
  return entry.specificFile
    && entry.target.replace(/\/+$/, '').toLowerCase() === lowerRel;
}

function isPublishablePath(rel, pkg, root, report) {
  const rootStrictIncluded = isRootMainBinBrowserPath(rel, pkg);
  if (isAlwaysIncludedPath(rel)) return true;
  if (isStrictMandatoryExcludedPath(rel)) return false;
  if (!Array.isArray(pkg.files)) {
    return applyIgnoreFiles(rel, pkg, root, true, report, null, null, rootStrictIncluded);
  }
  const entries = [];
  for (const rawEntry of pkg.files) {
    if (typeof rawEntry !== 'string' || rawEntry.length === 0) continue;
    const normalized = normalizeFilesEntry(rawEntry);
    if (!normalized.target) continue;
    let specificFile = false;
    let directory = false;
    if (root) {
      try {
        const stat = fs.lstatSync(path.resolve(root, normalized.target));
        const literal = !hasGlobMagic(normalized.target);
        specificFile = literal && stat.isFile();
        directory = literal && stat.isDirectory();
      } catch (error) {
        specificFile = false;
        directory = false;
        if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && report) {
          report(path.resolve(root, normalized.target), `unable to stat files entry: ${error?.message ?? String(error)}`);
        }
      }
    }
    entries.push({ negated: normalized.negated, target: normalized.target, specificFile, directory });
  }
  const requiredByTopDir = new Map();
  for (const entry of entries) {
    if (!entry.specificFile || entry.negated) continue;
    const targetParts = entry.target.replace(/\/+$/, '').split('/');
    if (targetParts.length !== 2 || !targetParts[0] || !targetParts[1]) continue;
    const dirKey = targetParts[0].toLowerCase();
    const base = targetParts[1];
    const list = requiredByTopDir.get(dirKey) ?? [];
    list.push({
      negated: true,
      pattern: base,
      dirOnly: false,
      anchored: false,
      regex: globPatternToRegExp(base),
    });
    requiredByTopDir.set(dirKey, list);
  }
  const lowerRel = rel.toLowerCase();
  let specificFound = false;
  let specificIncluded = false;
  for (const entry of entries) {
    if (!specificEntryTargetMatches(entry, lowerRel)) continue;
    specificFound = true;
    specificIncluded = !entry.negated;
    break;
  }
  const parentTraversed = fileParentsAreTraversed(rel, entries, pkg);
  if (!parentTraversed) return false;
  let entryIncluded = false;
  for (const entry of entries) {
    if (entry.specificFile) continue;
    if (matchesFileEntry(rel, entry, true)) entryIncluded = !entry.negated;
  }
  let rootIncluded = specificFound ? specificIncluded : entryIncluded;
  if (rootStrictIncluded) rootIncluded = true;
  const parts = rel.split('/');
  if (parts.length === 1 && specificFound) return rootStrictIncluded || specificIncluded;
  const directChild = parts.length === 2;
  if (directChild) {
    const exact = directoryEntryIncludedAsFile(parts[0], entries);
    if (!rootIncluded && !exact) return false;
  } else if (parts.length > 2 && !rootIncluded && !hasTraversableDirectoryMatch(entries, parts)) {
    return false;
  }
  if (directChild) {
    const dirParts = [parts[0]];
    if (!directoryPrefixPasses(dirParts, pkg, root, report, requiredByTopDir, entries)) return false;
    return applyIgnoreLevels(rel, pkg, root, rootIncluded, report, requiredByTopDir, entries, rootStrictIncluded);
  }
  return applyIgnoreFiles(rel, pkg, root, rootIncluded, report, requiredByTopDir, entries, rootStrictIncluded);
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSymlinkTarget(realRoot, rel, info) {
  if (!info || !info.real) return false;
  return path.resolve(realRoot, rel) !== path.resolve(info.real);
}

function inspectTarget(lexicalRoot, realRoot, target) {
  const lexicalDir = path.resolve(target) === path.resolve(lexicalRoot);
  if (!lexicalDir && !isInsideRoot(lexicalRoot, target)) return { state: 'outside' };
  let real;
  try {
    real = fs.realpathSync(target);
  } catch {
    return { state: 'missing' };
  }
  const realDir = real === path.resolve(realRoot);
  if (!realDir && !isInsideRoot(realRoot, real)) return { state: 'outside' };
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { state: 'missing' };
  }
  return { state: stat.isFile() ? 'file' : 'directory', real };
}

function collectExportsTargets(exportsField, out = []) {
  if (typeof exportsField === 'string') out.push(exportsField);
  else if (exportsField && typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) collectExportsTargets(value, out);
  }
  return out;
}

const EXPORTS_WALK_SKIP = new Set(['node_modules', '.git', '.runtime', '.loopx']);

function exportsWildcardToRegExp(pattern) {
  let source = '';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else source += escapeRegexLiteralChar(ch);
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return /(?!)/;
  }
}

function expandExportsWildcard(pattern, root, report) {
  const variants = expandBraces(pattern).map((variant) => exportsWildcardToRegExp(variant));
  const matches = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code !== 'ENOENT' && report) {
        report(dir, `unable to read directory for exports wildcard: ${error?.message ?? String(error)}`);
      }
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!EXPORTS_WALK_SKIP.has(entry.name)) walk(full, rel);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (variants.some((regex) => regex.test(rel))) matches.push(rel);
    }
  };
  walk(root, '');
  return matches.sort();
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

function literalSpecifier(token) {
  if (token?.type === 'string') return token.value;
  if (token?.type === 'template' && !token.hasInterpolation) return token.value;
  return null;
}

function readDynamicLiteral(tokens, openIndex) {
  let j = openIndex + 1;
  let groups = 0;
  while (tokens[j]?.type === 'punct' && tokens[j].value === '(') {
    groups += 1;
    j += 1;
  }
  const literal = literalSpecifier(tokens[j]);
  if (literal === null) return null;
  j += 1;
  for (let g = 0; g < groups; g += 1) {
    if (!(tokens[j]?.type === 'punct' && tokens[j].value === ')')) return null;
    j += 1;
  }
  const after = tokens[j];
  if (after?.type === 'punct' && (after.value === ')' || after.value === ',')) return literal;
  return null;
}

function moduleRequireCalleeStart(tokens, index) {
  if (!(tokens[index]?.type === 'ident' && tokens[index].value === 'require')) return -1;
  const dot = tokens[index - 1];
  if (!(dot?.type === 'punct' && dot.value === '.')) return -1;
  let receiverIndex = index - 2;
  if (tokens[receiverIndex]?.type === 'punct' && tokens[receiverIndex].value === '?') receiverIndex -= 1;
  const receiver = tokens[receiverIndex];
  if (!(receiver?.type === 'ident' && receiver.value === 'module'
      && !isPropertyAccessAt(tokens, receiverIndex))) return -1;
  return receiverIndex;
}

function isGroupingParenOpen(tokens, openIndex) {
  if (openIndex < 0) return false;
  const before = tokens[openIndex - 1];
  if (!before) return true;
  if (before.type === 'punct') {
    return !['.', '#', ')', ']', '}'].includes(before.value);
  }
  if (before.type === 'ident') {
    if (isPropertyAccessAt(tokens, openIndex - 1)) return false;
    return ['return', 'throw', 'typeof', 'void', 'delete', 'await', 'yield',
      'case', 'of', 'in', 'else', 'do', 'export', 'default'].includes(before.value);
  }
  return false;
}

function callOpenAfterCallee(tokens, calleeStart, calleeEnd) {
  const opens = [];
  let open = calleeStart - 1;
  while (tokens[open]?.type === 'punct' && tokens[open].value === '('
      && isGroupingParenOpen(tokens, open)) {
    opens.push(open);
    open -= 1;
  }
  let after = calleeEnd + 1;
  while (opens.length > 0 && tokens[after]?.type === 'punct' && tokens[after].value === ')'
      && tokens[after].openIndex === opens[0]) {
    opens.shift();
    after += 1;
  }
  const token = tokens[after];
  if (token?.type === 'punct' && token.value === '(') return after;
  if (token?.type === 'punct' && token.value === '?'
      && tokens[after + 1]?.type === 'punct' && tokens[after + 1].value === '.'
      && tokens[after + 2]?.type === 'punct' && tokens[after + 2].value === '(') {
    return after + 2;
  }
  return -1;
}

function extractSpecifiers(text, isModule = true) {
  const tokens = tokenize(text, isModule);
  const specifiers = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'ident') continue;
    let cjsCallOpen = -1;
    let moduleCallOpen = -1;
    if (!isModule && token.value === 'require' && !isPropertyAccessAt(tokens, index)) {
      cjsCallOpen = callOpenAfterCallee(tokens, index, index);
    }
    if (!isModule) {
      const moduleStart = moduleRequireCalleeStart(tokens, index);
      if (moduleStart >= 0) {
        moduleCallOpen = callOpenAfterCallee(tokens, moduleStart, index);
      }
    }
    if (isPropertyAccessAt(tokens, index) && moduleCallOpen < 0) continue;
    if (token.value === 'import') {
      const next = tokens[index + 1];
      if (next?.type === 'string') {
        specifiers.push({ specifier: next.value, kind: 'import' });
        continue;
      }
      if (next?.type === 'punct' && next.value === '(') {
        const literal = readDynamicLiteral(tokens, index + 1);
        if (literal !== null) specifiers.push({ specifier: literal, kind: 'import' });
      }
    } else if (token.value === 'from') {
      if (!isFromClauseAt(tokens, index)) continue;
      const next = tokens[index + 1];
      if (next?.type === 'string') specifiers.push({ specifier: next.value, kind: 'import' });
    } else if (cjsCallOpen >= 0 || moduleCallOpen >= 0) {
      const callOpen = cjsCallOpen >= 0 ? cjsCallOpen : moduleCallOpen;
      const literal = readDynamicLiteral(tokens, callOpen);
      if (literal !== null) specifiers.push({ specifier: literal, kind: 'require' });
    }
  }
  return specifiers;
}

function resolveCommonJsTarget(candidate, realRoot, depth = 0) {
  if (depth > 8) return { state: 'missing' };
  const base = path.resolve(candidate);
  const fileCandidates = [base, `${base}.js`, `${base}.json`, `${base}.node`];
  for (const item of fileCandidates) {
    const info = inspectTarget(realRoot, realRoot, item);
    if (info.state === 'outside') return { state: 'outside' };
    if (info.state === 'file') return { state: 'file', path: item, info };
  }
  const dirInfo = inspectTarget(realRoot, realRoot, base);
  if (dirInfo.state === 'outside') return { state: 'outside' };
  if (dirInfo.state !== 'directory') return { state: 'missing' };
  const pkgPath = path.join(base, 'package.json');
  const pkgInfo = inspectTarget(realRoot, realRoot, pkgPath);
  if (pkgInfo.state === 'outside') return { state: 'outside' };
  if (pkgInfo.state === 'file') {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (error) {
      return { state: 'invalid', path: pkgPath, message: error?.message ?? 'invalid package.json' };
    }
    if (data && typeof data.main === 'string' && data.main.trim()) {
      const mainResolved = resolveCommonJsTarget(path.resolve(base, data.main), realRoot, depth + 1);
      if (mainResolved.state !== 'missing') return mainResolved;
    }
  }
  for (const name of ['index.js', 'index.json', 'index.node']) {
    const item = path.join(base, name);
    const info = inspectTarget(realRoot, realRoot, item);
    if (info.state === 'outside') return { state: 'outside' };
    if (info.state === 'file') return { state: 'file', path: item, info };
  }
  return { state: 'missing' };
}

function isRelativeSpecifier(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function isAbsoluteOrFileUrlSpecifier(specifier) {
  return specifier.startsWith('/') || /^file:/i.test(specifier);
}

export function runGuard({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const findings = [];
  const push = (code, filePath, message) => findings.push({ code, path: filePath, message });
  const reportedFs = new Set();
  const reportFs = (filePath, message) => {
    let relPath = path.isAbsolute(filePath) ? path.relative(resolvedRoot, filePath) : filePath;
    relPath = normalizeRel(relPath || filePath);
    const key = `${relPath}\u0000${message}`;
    if (reportedFs.has(key)) return;
    reportedFs.add(key);
    push('BUILD_FS_READ_FAILED', relPath, message);
  };
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'package.json'), 'utf8'));
  } catch (error) {
    push('BUILD_PACKAGE_INVALID', 'package.json', error?.message ?? 'package.json is missing or invalid JSON');
    return { ok: false, root: resolvedRoot, findings, summary: { entrypoints: 0, modules: 0, findings: 1 } };
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    push('BUILD_PACKAGE_INVALID', 'package.json', 'package.json must be an object');
    return { ok: false, root: resolvedRoot, findings, summary: { entrypoints: 0, modules: 0, findings: 1 } };
  }
  let realRoot = resolvedRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    // keep lexical root; missing files are reported individually below
  }

  const entryPaths = [];
  const addEntryPath = (rel) => {
    if (!entryPaths.includes(rel)) entryPaths.push(rel);
  };
  const exportTargets = [];
  for (const target of collectExportsTargets(pkg.exports)) {
    const rel = normalizeRel(target);
    if (hasGlobMagic(rel)) {
      if (path.isAbsolute(rel) || rel.split('/').includes('..')) {
        push('BUILD_EXPORTS_INVALID', rel, 'exports target escapes repository root');
      } else {
        for (const match of expandExportsWildcard(rel, resolvedRoot, reportFs)) exportTargets.push(match);
      }
      continue;
    }
    exportTargets.push(rel);
  }
  for (const rel of exportTargets) {
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') {
      push('BUILD_EXPORTS_INVALID', rel, 'exports target escapes repository root');
    } else if (info.state !== 'file') {
      push('BUILD_EXPORTS_INVALID', rel, 'exports target is missing');
    } else if (isSymlinkTarget(realRoot, rel, info)) {
      push('BUILD_EXPORTS_INVALID', rel, 'exports target is a symlink excluded from the published package');
    } else {
      addEntryPath(rel);
    }
  }
  if (typeof pkg.main === 'string') {
    const rel = normalizeRel(pkg.main);
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') push('BUILD_MAIN_INVALID', rel, 'main target escapes repository root');
    else if (info.state !== 'file') push('BUILD_MAIN_INVALID', rel, 'main target is missing');
    else if (isSymlinkTarget(realRoot, rel, info)) push('BUILD_MAIN_INVALID', rel, 'main target is a symlink excluded from the published package');
    else addEntryPath(rel);
  }
  if (typeof pkg.browser === 'string') {
    const rel = normalizeRel(pkg.browser);
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') push('BUILD_BROWSER_INVALID', rel, 'browser target escapes repository root');
    else if (info.state !== 'file') push('BUILD_BROWSER_INVALID', rel, 'browser target is missing');
    else if (isSymlinkTarget(realRoot, rel, info)) push('BUILD_BROWSER_INVALID', rel, 'browser target is a symlink excluded from the published package');
    else addEntryPath(rel);
  }
  const binEntries = [];
  if (typeof pkg.bin === 'string') {
    binEntries.push([typeof pkg.name === 'string' ? pkg.name : 'bin', pkg.bin]);
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [name, target] of Object.entries(pkg.bin)) binEntries.push([name, target]);
  }
  for (const [name, target] of binEntries) {
    if (typeof target !== 'string') {
      push('BUILD_BIN_INVALID', 'package.json', `bin target must be a string: ${name}`);
      continue;
    }
    const rel = normalizeRel(target);
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') {
      push('BUILD_BIN_INVALID', rel, `bin target escapes repository root: ${name}`);
      continue;
    }
    if (info.state !== 'file') {
      push('BUILD_BIN_INVALID', rel, `bin target is missing: ${name}`);
      continue;
    }
    if (isSymlinkTarget(realRoot, rel, info)) {
      push('BUILD_BIN_INVALID', rel, `bin target is a symlink excluded from the published package: ${name}`);
      continue;
    }
    const firstLine = fs.readFileSync(full, 'utf8').split(/\r?\n/, 1)[0];
    if (firstLine !== NODE_SHEBANG) {
      push('BUILD_BIN_INVALID', rel, `bin target must start with "${NODE_SHEBANG}": ${name}`);
    }
    addEntryPath(rel);
  }
  for (const entry of pkg.files ?? []) {
    if (typeof entry !== 'string') continue;
    const normalizedEntry = normalizeFilesEntry(entry);
    if (normalizedEntry.negated) continue;
    const filesTarget = normalizedEntry.target;
    if (!filesTarget) continue;
    const rel = normalizeRel(filesTarget);
    if (hasGlobMagic(rel)) {
      if (rel.split('/').includes('..')) {
        push('BUILD_FILES_INVALID', rel, 'files glob escapes repository root');
      }
      continue;
    }
    const full = path.resolve(resolvedRoot, rel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'outside') push('BUILD_FILES_INVALID', rel, 'files entry escapes repository root');
    else if (info.state === 'missing') push('BUILD_FILES_INVALID', rel, 'files entry is missing');
    else if (isSymlinkTarget(realRoot, rel, info)) push('BUILD_FILES_INVALID', rel, 'files entry is a symlink excluded from the published package');
  }

  if (entryPaths.length === 0) {
    push('BUILD_NO_ENTRYPOINTS', 'package.json', 'no exports or bin entry points found');
  }
  for (const rel of entryPaths) {
    if (!isPublishablePath(rel, pkg, resolvedRoot, reportFs)) {
      push('BUILD_ENTRY_NOT_PACKED', rel, 'entry point is excluded from the published package files list');
    }
  }

  const toGraphRel = (lexicalRel) => {
    const full = path.resolve(resolvedRoot, lexicalRel);
    const info = inspectTarget(resolvedRoot, realRoot, full);
    if (info.state === 'file' && info.real) {
      return normalizeRel(path.relative(realRoot, info.real));
    }
    return normalizeRel(lexicalRel);
  };
  const queue = [...new Set(entryPaths.map(toGraphRel))];
  const seen = new Set();
  while (queue.length > 0) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!/\.(?:mjs|js|cjs)$/.test(rel)) continue;
    const full = path.resolve(realRoot, rel);
    const info = inspectTarget(realRoot, realRoot, full);
    if (info.state === 'outside') {
      push('BUILD_IMPORT_OUTSIDE_ROOT', rel, 'module resolves outside the repository root');
      continue;
    }
    if (info.state !== 'file') {
      push('BUILD_IMPORT_UNRESOLVED', rel, 'imported module does not exist');
      continue;
    }
    const importerUrl = pathToFileURL(info.real ?? full);
    const moduleMode = rel.endsWith('.mjs') || (rel.endsWith('.js') && pkg.type === 'module');
    for (const dependency of extractSpecifiers(fs.readFileSync(full, 'utf8'), moduleMode)) {
      const specifier = dependency.specifier;
      const isRequire = dependency.kind === 'require';
      const relative = isRelativeSpecifier(specifier);
      if (!relative && !isAbsoluteOrFileUrlSpecifier(specifier)) continue;
      let candidate;
      try {
        const url = new URL(specifier, importerUrl);
        if (url.protocol !== 'file:') continue;
        url.search = '';
        url.hash = '';
        candidate = path.resolve(fileURLToPath(url));
      } catch {
        push('BUILD_IMPORT_UNRESOLVED', rel, `unresolvable import specifier: ${specifier}`);
        continue;
      }
      let candidateInfo = inspectTarget(realRoot, realRoot, candidate);
      if (candidateInfo.state === 'outside') {
        push('BUILD_IMPORT_OUTSIDE_ROOT', rel, `import escapes repository root: ${specifier}`);
        continue;
      }
      if (isRequire) {
        const resolved = resolveCommonJsTarget(candidate, realRoot);
        if (resolved.state === 'outside') {
          push('BUILD_IMPORT_OUTSIDE_ROOT', rel, `import escapes repository root: ${specifier}`);
          continue;
        }
        if (resolved.state === 'invalid') {
          const manifestRel = normalizeRel(path.relative(realRoot, resolved.path));
          push('BUILD_PACKAGE_INVALID', manifestRel, `invalid nested package.json: ${resolved.message}`);
          continue;
        }
        if (resolved.state !== 'file') {
          push('BUILD_IMPORT_UNRESOLVED', rel, `unresolved relative import: ${specifier}`);
          continue;
        }
        candidate = resolved.path;
        candidateInfo = resolved.info;
      } else if (candidateInfo.state !== 'file') {
        push('BUILD_IMPORT_UNRESOLVED', rel, `unresolved relative import: ${specifier}`);
        continue;
      }
      if (path.resolve(candidate) !== path.resolve(candidateInfo.real ?? candidate)) {
        push('BUILD_IMPORT_NOT_PACKED', rel, `imported module is a symlink excluded from the published package: ${specifier}`);
        continue;
      }
      const targetRel = normalizeRel(path.relative(realRoot, candidateInfo.real ?? candidate));
      if (!isPublishablePath(targetRel, pkg, resolvedRoot, reportFs)) {
        push('BUILD_IMPORT_NOT_PACKED', rel, `imported module is excluded from the published package: ${specifier}`);
        continue;
      }
      if (!seen.has(targetRel)) queue.push(targetRel);
    }
  }

  return {
    ok: findings.length === 0,
    root: resolvedRoot,
    findings,
    summary: { entrypoints: entryPaths.length, modules: seen.size, findings: findings.length },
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

const USAGE = `Usage: node scripts/build-gate.mjs [--root <dir>] [--json] [--help]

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
        process.stdout.write(
          `build-gate: OK (${result.summary.entrypoints} entrypoints, ${result.summary.modules} modules resolved)\n`,
        );
      } else {
        for (const finding of result.findings) {
          process.stderr.write(`${finding.code} ${finding.path}: ${finding.message}\n`);
        }
        process.stderr.write(`build-gate: ${result.findings.length} finding(s)\n`);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    process.stderr.write(`build-gate: ${error?.message ?? String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
